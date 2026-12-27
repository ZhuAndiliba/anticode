//! Native OS child WebView browser engine (`tauri::Window::add_child`).
//!
//! Renders real pages natively inside the AntiCode Browser tab using the OS engine:
//! - macOS: WKWebView (Safari WebKit)
//! - Windows: WebView2 (Chromium Edge)
//! - Linux: WebKitGTK
//!
//! Zero extra bundle weight, 120Hz native scrolling/IME/fonts/selection, isolated persistent
//! browsing profile, strict L3 + Tauri-internal navigation blocking, and a lightweight JS
//! debugging probe feeding the exact same 13 MCP tools and DevTools drawer as the Chrome engine.

use crate::{
    browser::{
        picker_script::{
            PickerScriptEvent, build_picker_disable_script, build_picker_enable_script,
            parse_picker_event_value,
        },
        process::{
            BrowserTabInfo, CONSOLE_BUFFER_CAP, ConsoleEntry, DEFAULT_BROWSER_SESSION_KEY,
            DevtoolsEvent, MAX_BROWSER_TABS, MAX_RESPONSE_BODY_BYTES, NETWORK_BUFFER_CAP,
            NetworkBodyResult, NetworkEntry, ProfileClearMode, ProfileClearResult,
            normalize_session_key,
        },
        security::{
            BrowserControlLock, BrowserSecurityGuard, SystemDnsResolver, redact_headers,
            redact_secret_text, truncate_utf8,
        },
    },
    mobile_link::pairing::now_epoch_ms,
};
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex, RwLock as StdRwLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Webview, WebviewUrl,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
};
use tokio::{sync::broadcast, time::timeout};
use url::Url;
use uuid::Uuid;

/// Prefix distinguishing native child WebView tabs from Chrome CDP tabs.
pub const NATIVE_TAB_ID_PREFIX: &str = "nat-";
/// Prefix used for Tauri child Webview labels (excluded from main ACL `"webviews": ["main"]`).
const NATIVE_WEBVIEW_LABEL_PREFIX: &str = "browser-native-";
/// Fixed 16-byte profile UUID isolating native browser browsing data from the host UI webview.
const NATIVE_BROWSER_PROFILE_UUID: [u8; 16] = *b"anticode-nat-brw";
const EVAL_TIMEOUT: Duration = Duration::from_secs(6);
const MAX_EVAL_RESULT_BYTES: usize = 16 * 1024;
const DEFAULT_NETWORK_DETAIL_BYTES: usize = 32 * 1024;
const PROBE_POLL_INTERVAL: Duration = Duration::from_millis(450);

/// Active browser engine selector.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum BrowserEngineMode {
    /// Tauri 2 native OS child WebView (default, zero download, real native feel).
    #[default]
    Native,
    /// Headless Chrome for Testing + CDP screencast (remote external sites / deep CDP capture).
    Chrome,
}

impl BrowserEngineMode {
    pub fn from_str_lossy(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "chrome" | "cdp" | "chromium" => Self::Chrome,
            _ => Self::Native,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::Chrome => "chrome",
        }
    }
}

/// Engine capability status returned to the frontend.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserEngineStatus {
    pub mode: BrowserEngineMode,
    pub native_supported: bool,
    pub native_engine_label: String,
    pub chrome_installed: bool,
}

/// Logical CSS-pixel viewport rect synchronized from the frontend stage container.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct NativeBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Default for NativeBounds {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            width: 800.0,
            height: 600.0,
        }
    }
}

impl NativeBounds {
    pub fn is_renderable(self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width >= 40.0
            && self.height >= 40.0
    }

    pub fn to_tauri_rect(self) -> Rect {
        Rect {
            position: LogicalPosition::new(self.x.max(0.0), self.y.max(0.0)).into(),
            size: LogicalSize::new(self.width.max(40.0), self.height.max(40.0)).into(),
        }
    }
}

pub fn is_native_tab_id(tab_id: &str) -> bool {
    tab_id.starts_with(NATIVE_TAB_ID_PREFIX)
}

pub fn native_engine_platform_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "WebKit 原生引擎 (macOS)"
    } else if cfg!(target_os = "windows") {
        "WebView2 Chromium 原生引擎 (Windows)"
    } else {
        "WebKitGTK 原生引擎 (Linux)"
    }
}

/// Standard desktop browser User-Agent for WebKit-based native child WebViews.
///
/// macOS WKWebView and Linux WebKitGTK omit `Version/... Safari/...` by default, which causes
/// sites like Baidu, Cloudflare, and OAuth login pages to serve broken legacy/HTTP-downgrade
/// fallback pages. Windows WebView2 already sends a full Edge/Chromium UA so we leave it intact.
pub fn native_webview_user_agent() -> Option<&'static str> {
    if cfg!(target_os = "macos") {
        Some("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15")
    } else if cfg!(target_os = "linux") {
        Some("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15")
    } else {
        None
    }
}

/// Pure navigation guard executed inside `WebviewBuilder::on_navigation` for live user browsing
/// and subframes inside the OS-native child WebView.
///
/// Enforces strict host & L3 hard boundaries without breaking normal web interactivity:
/// 1. Hard-blocks all Tauri / AntiCode internal protocols & `.localhost` custom-protocol hosts so
///    an external browser tab can NEVER reach an `is_local_url` origin.
/// 2. Hard-blocks `file:`, `chrome:`, `devtools:`, `view-source:`, cloud metadata IPs/hosts, and
///    host control-plane ports (47600, LS, MCP, CDP).
/// 3. Allows in-page interactive & subframe schemes (`about:blank`, `about:srcdoc`, `blob:`,
///    `data:`, `javascript:`) and user-browsed `http:`/`https:` (including intranet & proxy TUN).
///
/// Note: AI-initiated MCP navigation (`execute_mcp_tool`) always goes through
/// `validate_ai_native_navigation` which enforces full `validate_navigation_url_with_dns`.
pub fn validate_native_webview_navigation(
    security: &BrowserSecurityGuard,
    url: &Url,
) -> std::result::Result<(), String> {
    let raw = url.as_str();
    let lower = raw.to_ascii_lowercase();
    if lower == "about:blank" || lower == "about:srcdoc" {
        return Ok(());
    }

    let scheme = url.scheme().to_ascii_lowercase();
    if matches!(
        scheme.as_str(),
        "tauri" | "ipc" | "agplugin" | "agpreview" | "asset"
    ) {
        return Err(format!("安全策略禁止浏览器标签页访问内部协议 '{scheme}:'。"));
    }

    // Permit benign in-page button links and embedded subframe content while still blocking
    // `file:`, `chrome:`, `devtools:`, `view-source:` and unknown external desktop handlers.
    if matches!(scheme.as_str(), "javascript" | "blob" | "data") {
        return Ok(());
    }

    if let Some(host) = url.host_str().map(str::to_ascii_lowercase)
        && (host == "tauri.localhost"
            || host == "ipc.localhost"
            || host == "agplugin.localhost"
            || host == "agpreview.localhost"
            || host == "asset.localhost"
            || host.ends_with(".tauri.localhost"))
    {
        return Err(format!("安全策略禁止浏览器标签页访问宿主内部地址 '{host}'。"));
    }

    security
        .validate_user_navigation_url(raw)
        .map(|_| ())
        .map_err(|reason| reason.to_string())
}

/// Validates a top-level URL typed by the user in the address bar or opened via `target="_blank"`.
/// Blocks Tauri internal origins, `file:`/`javascript:`/`data:`, cloud metadata, and host control
/// ports, while allowing normal `http:`/`https:` (including LAN and proxy TUN DNS).
pub fn validate_native_user_top_level_url(
    security: &BrowserSecurityGuard,
    raw_url: &str,
) -> Result<Url> {
    let parsed = security
        .validate_user_navigation_url(raw_url)
        .map_err(|reason| anyhow!("{reason}"))?;
    if let Some(host) = parsed.host_str().map(str::to_ascii_lowercase)
        && (host == "tauri.localhost"
            || host == "ipc.localhost"
            || host == "agplugin.localhost"
            || host == "agpreview.localhost"
            || host == "asset.localhost"
            || host.ends_with(".tauri.localhost"))
    {
        bail!("安全策略禁止浏览器标签页访问宿主内部地址 '{host}'。");
    }
    Ok(parsed)
}

/// Strict L3 + DNS-rebinding validator for AI-initiated MCP navigation (`browser_navigate` /
/// `browser_tabs`).
pub async fn validate_native_ai_top_level_url(
    security: &BrowserSecurityGuard,
    raw_url: &str,
) -> Result<Url> {
    let parsed = security
        .validate_navigation_url_with_dns(raw_url, &SystemDnsResolver)
        .await
        .map_err(|reason| anyhow!("{reason}"))?;
    if let Some(host) = parsed.host_str().map(str::to_ascii_lowercase)
        && (host == "tauri.localhost"
            || host == "ipc.localhost"
            || host == "agplugin.localhost"
            || host == "agpreview.localhost"
            || host == "asset.localhost"
            || host.ends_with(".tauri.localhost"))
    {
        bail!("安全策略禁止浏览器标签页访问宿主内部地址 '{host}'。");
    }
    Ok(parsed)
}

/// Normalizes callback JSON returned by `Webview::eval_with_callback` across macOS WKWebView,
/// Windows WebView2, and Linux WebKitGTK.
///
/// Because JS helper scripts return `JSON.stringify(obj)`, `wry` encodes that JS string as a JSON
/// string literal (`"{\"ok\":true}"`). This function cleanly unwraps one string-encoded JSON layer
/// while also accepting direct JSON values.
pub fn parse_eval_callback_json(raw: &str) -> Result<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "undefined" {
        return Ok(Value::Null);
    }
    let first: Value =
        serde_json::from_str(trimmed).context("Failed parsing webview eval callback JSON")?;
    if let Value::String(inner) = first {
        let inner_trimmed = inner.trim();
        if inner_trimmed.is_empty() {
            return Ok(Value::Null);
        }
        if let Ok(parsed_inner) = serde_json::from_str::<Value>(inner_trimmed) {
            return Ok(parsed_inner);
        }
        return Ok(Value::String(inner));
    }
    Ok(first)
}

/// Lightweight page-side debugging probe injected via `WebviewBuilder::initialization_script`.
///
/// Strict security invariants:
/// - Contains ZERO references to Tauri IPC, credentials, host paths, or internal tokens.
/// - Exposed only via a non-enumerable read-only symbol/property (`window.__agNativeProbe`).
/// - Captures bounded Console + Fetch/XHR ring buffers, tracks human interaction timestamps for
///   Human-Always-Wins preemption, and implements DOM snapshot/query/click/type/scroll/eval.
const NATIVE_PROBE_INIT_SCRIPT: &str = r#"
(function () {
  if (window.__agNativeProbe) return;
  var CONSOLE_CAP = 300;
  var NET_CAP = 200;
  var BODY_CAP = 65536;
  var consoleSeq = 0;
  var netSeq = 0;
  var consoleBuf = [];
  var netBuf = [];
  var netBodyMap = new Map();
  var refMap = new Map();
  var asyncEvals = new Map();
  var lastHumanMs = 0;

  function nowMs() { return Date.now(); }

  function truncateStr(s, maxLen) {
    if (typeof s !== 'string') return '';
    return s.length > maxLen ? s.slice(0, maxLen) : s;
  }

  function safeFormatArg(arg) {
    if (arg === null) return 'null';
    if (arg === undefined) return 'undefined';
    if (typeof arg === 'string') return arg;
    if (typeof arg === 'number' || typeof arg === 'boolean') return String(arg);
    if (arg instanceof Error) return arg.stack || (arg.name + ': ' + arg.message);
    try { return JSON.stringify(arg); } catch (_) { return String(arg); }
  }

  function pushConsole(level, text, stack, sourceUrl, lineNumber) {
    consoleSeq += 1;
    consoleBuf.push({
      seq: consoleSeq,
      level: level || 'log',
      text: truncateStr(String(text || ''), 4000),
      stack: stack ? truncateStr(String(stack), 4000) : null,
      sourceUrl: sourceUrl || null,
      lineNumber: typeof lineNumber === 'number' && lineNumber > 0 ? lineNumber : null,
      timestampMs: nowMs()
    });
    if (consoleBuf.length > CONSOLE_CAP) {
      consoleBuf.splice(0, consoleBuf.length - CONSOLE_CAP);
    }
  }

  function pushNet(entry, bodyText) {
    netSeq += 1;
    entry.seq = netSeq;
    netBuf.push(entry);
    if (typeof bodyText === 'string' && bodyText.length > 0) {
      netBodyMap.set(entry.requestId, truncateStr(bodyText, BODY_CAP));
    }
    if (netBuf.length > NET_CAP) {
      var dropped = netBuf.splice(0, netBuf.length - NET_CAP);
      for (var i = 0; i < dropped.length; i++) {
        netBodyMap.delete(dropped[i].requestId);
      }
    }
  }

  function isTextMime(ct) {
    if (!ct) return false;
    var low = String(ct).toLowerCase();
    if (low.indexOf('event-stream') >= 0) return false;
    return low.indexOf('json') >= 0 || low.indexOf('text/') >= 0 || low.indexOf('xml') >= 0 || low.indexOf('javascript') >= 0 || low.indexOf('urlencoded') >= 0;
  }

  function formatConsoleArgs(args) {
    if (!args || args.length === 0) return '';
    var first = args[0];
    if (typeof first === 'string' && first.indexOf('%c') >= 0) {
      var out = '';
      var argIdx = 1;
      for (var i = 0; i < first.length; i++) {
        if (first.charAt(i) === '%' && i + 1 < first.length) {
          var spec = first.charAt(i + 1);
          if (spec === '%') {
            out += '%';
            i += 1;
            continue;
          }
          if (spec === 'c') {
            if (argIdx < args.length) argIdx += 1;
            i += 1;
            continue;
          }
          if (spec === 's' || spec === 'd' || spec === 'i' || spec === 'f' || spec === 'o' || spec === 'O') {
            if (argIdx < args.length) {
              out += safeFormatArg(args[argIdx]);
              argIdx += 1;
              i += 1;
              continue;
            }
          }
        }
        out += first.charAt(i);
      }
      var rest = [];
      if (out.length > 0) rest.push(out);
      for (var k = argIdx; k < args.length; k++) {
        rest.push(safeFormatArg(args[k]));
      }
      return rest.join(' ');
    }
    var parts = [];
    for (var j = 0; j < args.length; j++) parts.push(safeFormatArg(args[j]));
    return parts.join(' ');
  }

  // 1. Hook console methods
  ['log', 'info', 'warn', 'error', 'debug'].forEach(function (lvl) {
    var orig = console[lvl];
    if (typeof orig !== 'function') return;
    console[lvl] = function () {
      try {
        var hasStyleFmt = arguments.length > 0 && typeof arguments[0] === 'string' && arguments[0].indexOf('%c') >= 0;
        var formatted = formatConsoleArgs(arguments);
        if (!hasStyleFmt || formatted.trim().length > 0) {
          pushConsole(lvl, formatted, null, null, null);
        }
      } catch (_) {}
      return orig.apply(this, arguments);
    };
  });

  window.addEventListener('error', function (ev) {
    try {
      var msg = ev.message || (ev.error && ev.error.message) || 'Uncaught error';
      var stack = ev.error && ev.error.stack ? String(ev.error.stack) : null;
      pushConsole('error', msg, stack, ev.filename || null, ev.lineno || null);
    } catch (_) {}
  }, true);

  window.addEventListener('unhandledrejection', function (ev) {
    try {
      var reason = ev.reason;
      var msg = reason instanceof Error ? (reason.name + ': ' + reason.message) : safeFormatArg(reason);
      var stack = reason instanceof Error && reason.stack ? String(reason.stack) : null;
      pushConsole('error', 'UnhandledPromiseRejection: ' + msg, stack, null, null);
    } catch (_) {}
  }, true);

  // 2. Hook fetch
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      var reqId = 'nf-' + (netSeq + 1) + '-' + Math.random().toString(36).slice(2, 7);
      var method = 'GET';
      var url = '';
      var reqHeaders = {};
      try {
        if (typeof input === 'string') {
          url = input;
        } else if (input && typeof input.url === 'string') {
          url = input.url;
          if (input.method) method = String(input.method).toUpperCase();
        }
        if (init && init.method) method = String(init.method).toUpperCase();
        if (init && init.headers) {
          if (typeof Headers !== 'undefined' && init.headers instanceof Headers) {
            init.headers.forEach(function (v, k) { reqHeaders[k] = v; });
          } else if (typeof init.headers === 'object') {
            Object.keys(init.headers).forEach(function (k) { reqHeaders[k] = String(init.headers[k]); });
          }
        }
        url = new URL(url, location.href).href;
      } catch (_) {}
      var started = nowMs();
      return origFetch(input, init).then(function (resp) {
        var dur = Math.max(0, nowMs() - started);
        var resHeaders = {};
        var ct = '';
        try {
          resp.headers.forEach(function (v, k) {
            resHeaders[k] = v;
            if (k.toLowerCase() === 'content-type') ct = v;
          });
        } catch (_) {}
        var entry = {
          requestId: reqId,
          method: method,
          url: url,
          resourceType: 'Fetch',
          status: resp.status,
          statusText: resp.statusText || '',
          mimeType: ct ? ct.split(';')[0].trim() : null,
          requestHeaders: reqHeaders,
          responseHeaders: resHeaders,
          startedAtMs: started,
          durationMs: dur,
          encodedDataLength: Number(resHeaders['content-length'] || 0) || 0,
          failedError: null
        };
        var contentLen = Number(resHeaders['content-length'] || 0) || 0;
        if (resp.type !== 'opaque' && isTextMime(ct) && contentLen <= 524288) {
          try {
            resp.clone().text().then(function (txt) {
              entry.encodedDataLength = entry.encodedDataLength || txt.length;
              pushNet(entry, txt);
            }).catch(function () {
              pushNet(entry, '');
            });
          } catch (_) {
            pushNet(entry, '');
          }
        } else {
          pushNet(entry, '');
        }
        return resp;
      }, function (err) {
        pushNet({
          requestId: reqId,
          method: method,
          url: url,
          resourceType: 'Fetch',
          status: null,
          statusText: null,
          mimeType: null,
          requestHeaders: reqHeaders,
          responseHeaders: {},
          startedAtMs: started,
          durationMs: Math.max(0, nowMs() - started),
          encodedDataLength: 0,
          failedError: err && err.message ? String(err.message) : 'NetworkError'
        }, '');
        throw err;
      });
    };
  }

  // 3. Hook XMLHttpRequest
  if (typeof window.XMLHttpRequest === 'function') {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    var origSetHdr = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        this.__agMeta = {
          requestId: 'nx-' + (netSeq + 1) + '-' + Math.random().toString(36).slice(2, 7),
          method: String(method || 'GET').toUpperCase(),
          url: new URL(String(url || ''), location.href).href,
          reqHeaders: {},
          startedAtMs: nowMs()
        };
      } catch (_) {}
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
      if (this.__agMeta && k) this.__agMeta.reqHeaders[String(k)] = String(v);
      return origSetHdr.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      var xhr = this;
      var meta = xhr.__agMeta;
      if (meta) {
        meta.startedAtMs = nowMs();
        var recorded = false;
        var finalize = function (failedMsg) {
          if (recorded) return;
          recorded = true;
          var ct = '';
          var resHeaders = {};
          try {
            var rawHdrs = xhr.getAllResponseHeaders() || '';
            rawHdrs.trim().split(/[\r\n]+/).forEach(function (line) {
              var idx = line.indexOf(':');
              if (idx > 0) {
                var hk = line.slice(0, idx).trim().toLowerCase();
                var hv = line.slice(idx + 1).trim();
                resHeaders[hk] = hv;
                if (hk === 'content-type') ct = hv;
              }
            });
          } catch (_) {}
          var bodyText = '';
          try {
            if ((!xhr.responseType || xhr.responseType === 'text') && isTextMime(ct)) {
              bodyText = String(xhr.responseText || '');
            }
          } catch (_) {}
          pushNet({
            requestId: meta.requestId,
            method: meta.method,
            url: meta.url,
            resourceType: 'XHR',
            status: failedMsg ? null : (xhr.status || null),
            statusText: failedMsg ? null : (xhr.statusText || ''),
            mimeType: ct ? ct.split(';')[0].trim() : null,
            requestHeaders: meta.reqHeaders,
            responseHeaders: resHeaders,
            startedAtMs: meta.startedAtMs,
            durationMs: Math.max(0, nowMs() - meta.startedAtMs),
            encodedDataLength: bodyText.length,
            failedError: failedMsg || null
          }, bodyText);
        };
        xhr.addEventListener('loadend', function () {
          finalize(xhr.status === 0 ? 'XHR request failed' : null);
        });
      }
      return origSend.apply(this, arguments);
    };
  }

  // 4. Track real user interaction timestamps for Human-Always-Wins auto-preemption
  function markHuman(ev) {
    if (!ev || ev.isTrusted !== true) return;
    if (window.__agElementPicker && typeof window.__agElementPicker.isActive === 'function' && window.__agElementPicker.isActive()) {
      return;
    }
    lastHumanMs = nowMs();
  }
  window.addEventListener('pointerdown', markHuman, true);
  window.addEventListener('keydown', markHuman, true);
  window.addEventListener('wheel', markHuman, { capture: true, passive: true });

  // 5. DOM / Accessibility snapshot & interactive helpers
  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    var style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function inferRole(el) {
    var explicit = el.getAttribute('role');
    if (explicit) return explicit.toLowerCase();
    var tag = el.tagName.toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      var t = (el.type || 'text').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'range') return 'slider';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return 'img';
    if (el.isContentEditable) return 'textbox';
    if (el.getAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') return 'button';
    return '';
  }

  var INTERACTIVE_ROLES = {
    button: 1, link: 1, textbox: 1, searchbox: 1, combobox: 1,
    checkbox: 1, radio: 1, tab: 1, menuitem: 1, option: 1, switch: 1, slider: 1
  };

  function accessibleName(el) {
    var aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.placeholder && el.placeholder.trim()) return el.placeholder.trim();
      if (el.id) {
        var lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.innerText) return lbl.innerText.trim();
      }
      if (el.name) return el.name;
    }
    if (el.tagName === 'IMG' && el.alt) return el.alt.trim();
    var txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    return txt;
  }

  function flashAiHighlight(rect) {
    try {
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      var box = document.createElement('div');
      box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #2563eb;background:rgba(37,99,235,0.14);border-radius:4px;transition:opacity 320ms ease-out;'
        + 'left:' + Math.round(rect.left) + 'px;top:' + Math.round(rect.top) + 'px;width:' + Math.round(rect.width) + 'px;height:' + Math.round(rect.height) + 'px;';
      (document.body || document.documentElement).appendChild(box);
      setTimeout(function () { box.style.opacity = '0'; }, 240);
      setTimeout(function () { if (box.parentNode) box.parentNode.removeChild(box); }, 600);
    } catch (_) {}
  }

  function resolveElement(args) {
    if (args.ref) {
      var byRef = refMap.get(String(args.ref));
      if (!byRef || !document.contains(byRef)) {
        return { error: '未找到元素引用 ' + args.ref + '，请先调用 browser_snapshot 刷新。' };
      }
      return { el: byRef };
    }
    if (args.selector) {
      var bySel = document.querySelector(String(args.selector));
      if (!bySel) {
        return { error: '未在页面中找到选择器 ' + args.selector + ' 对应的元素。' };
      }
      return { el: bySel };
    }
    if (typeof args.x === 'number' && typeof args.y === 'number') {
      var atPt = document.elementFromPoint(args.x, args.y);
      return { el: atPt || document.body, point: { x: args.x, y: args.y } };
    }
    return { error: '必须提供 ref、selector 或 (x, y) 坐标。' };
  }

  function setInputValueCompat(el, val) {
    var proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement && window.HTMLInputElement.prototype;
    var desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, val);
    } else if ('value' in el) {
      el.value = val;
    } else if (el.isContentEditable) {
      el.textContent = val;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  var api = {
    drain: function (sinceConsoleSeq, sinceNetSeq) {
      var cItems = [];
      for (var i = 0; i < consoleBuf.length; i++) {
        if (consoleBuf[i].seq > sinceConsoleSeq) cItems.push(consoleBuf[i]);
      }
      var nItems = [];
      for (var j = 0; j < netBuf.length; j++) {
        if (netBuf[j].seq > sinceNetSeq) nItems.push(netBuf[j]);
      }
      var pickerEvents = (window.__agElementPicker && typeof window.__agElementPicker.drain === 'function')
        ? window.__agElementPicker.drain()
        : [];
      var pickerActive = Boolean(
        window.__agElementPicker && typeof window.__agElementPicker.isActive === 'function' && window.__agElementPicker.isActive()
      );
      return JSON.stringify({
        url: location.href,
        title: document.title || '',
        loading: document.readyState !== 'complete',
        historyLength: history.length || 1,
        viewportWidth: window.innerWidth || 0,
        viewportHeight: window.innerHeight || 0,
        humanInteractionMs: lastHumanMs,
        console: cItems,
        network: nItems,
        pickerEvents: pickerEvents,
        pickerActive: pickerActive
      });
    },
    getNetBody: function (requestId) {
      var body = netBodyMap.get(String(requestId));
      return JSON.stringify({ found: typeof body === 'string', body: body || '' });
    },
    snapshot: function (interactiveOnly, maxNodes) {
      refMap.clear();
      var limit = Math.max(10, Math.min(500, Number(maxNodes) || 200));
      var out = [];
      var refCounter = 0;
      var root = document.body || document.documentElement;
      if (root) {
        var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        var node = walker.currentNode;
        while (node && out.length < limit) {
          if (node.nodeType === 1 && isVisible(node)) {
            var role = inferRole(node);
            if (role) {
              var isInteractive = Boolean(INTERACTIVE_ROLES[role]);
              var name = accessibleName(node);
              if ((!interactiveOnly || isInteractive) && (isInteractive || name.length > 0)) {
                var isPwd = node.tagName === 'INPUT' && (node.type || '').toLowerCase() === 'password';
                var item = { role: role, name: truncateStr(name, 200) };
                if ('value' in node && typeof node.value === 'string' && node.value.length > 0) {
                  item.value = isPwd ? '[REDACTED_PASSWORD]' : truncateStr(node.value, 200);
                }
                if (isInteractive) {
                  refCounter += 1;
                  var refId = 'e' + refCounter;
                  refMap.set(refId, node);
                  item.ref = refId;
                }
                out.push(item);
              }
            }
          }
          node = walker.nextNode();
        }
      }
      return JSON.stringify({
        url: location.href,
        title: document.title || '',
        nodeCount: out.length,
        nodes: out
      });
    },
    domQuery: function (selector, mode, limit) {
      try {
        var nodes = Array.prototype.slice.call(document.querySelectorAll(selector), 0, limit);
        var rows = nodes.map(function (el) {
          var isPwd = el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password';
          if (mode === 'box') {
            var r = el.getBoundingClientRect();
            return { tag: el.tagName.toLowerCase(), x: r.x, y: r.y, width: r.width, height: r.height };
          }
          if (mode === 'attributes') {
            var attrs = {};
            var list = el.attributes || [];
            for (var i = 0; i < list.length; i++) {
              var a = list[i];
              attrs[a.name] = (isPwd && a.name === 'value') ? '[REDACTED]' : a.value;
            }
            return { tag: el.tagName.toLowerCase(), attributes: attrs };
          }
          if (mode === 'outerHTML') {
            return isPwd ? '<input type="password" value="[REDACTED]">' : el.outerHTML;
          }
          return isPwd ? '[REDACTED_PASSWORD]' : (el.innerText != null ? el.innerText : (el.textContent || ''));
        });
        return JSON.stringify({ ok: true, value: rows });
      } catch (err) {
        return JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) });
      }
    },
    waitCheck: function (selector, text, urlContains) {
      var okUrl = !urlContains || location.href.indexOf(urlContains) >= 0;
      var okSel = !selector || Boolean(document.querySelector(selector));
      var okTxt = !text || ((document.body && document.body.innerText) || '').indexOf(text) >= 0;
      return JSON.stringify({ matched: okUrl && okSel && okTxt, url: location.href, title: document.title || '' });
    },
    click: function (args) {
      var resolved = resolveElement(args || {});
      if (resolved.error) return JSON.stringify({ ok: false, error: resolved.error });
      var el = resolved.el;
      if (el && typeof el.scrollIntoView === 'function' && !resolved.point) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }
      var r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 24, height: 24 };
      var cx = resolved.point ? resolved.point.x : (r.left + r.width / 2);
      var cy = resolved.point ? resolved.point.y : (r.top + r.height / 2);
      flashAiHighlight({ left: resolved.point ? cx - 12 : r.left, top: resolved.point ? cy - 12 : r.top, width: Math.max(24, r.width), height: Math.max(24, r.height) });
      var btn = args.button === 'right' ? 2 : (args.button === 'middle' ? 1 : 0);
      var count = Number(args.clickCount) || 1;
      var evInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: btn, detail: count };
      if (el) {
        if (typeof el.focus === 'function') el.focus();
        el.dispatchEvent(new MouseEvent('pointerdown', evInit));
        el.dispatchEvent(new MouseEvent('mousedown', evInit));
        el.dispatchEvent(new MouseEvent('pointerup', evInit));
        el.dispatchEvent(new MouseEvent('mouseup', evInit));
        if (btn === 0 && typeof el.click === 'function') {
          el.click();
          if (count >= 2) el.dispatchEvent(new MouseEvent('dblclick', evInit));
        } else {
          el.dispatchEvent(new MouseEvent(btn === 2 ? 'contextmenu' : 'click', evInit));
        }
      }
      return JSON.stringify({ ok: true, x: cx, y: cy, width: r.width, height: r.height });
    },
    type: function (args) {
      var el = null;
      if (args.ref || args.selector) {
        var resolved = resolveElement(args);
        if (resolved.error) return JSON.stringify({ ok: false, error: resolved.error });
        el = resolved.el;
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        }
        if (el && typeof el.focus === 'function') el.focus();
        if (el && el.getBoundingClientRect) flashAiHighlight(el.getBoundingClientRect());
      } else {
        el = document.activeElement || document.body;
      }
      if (!el) return JSON.stringify({ ok: false, error: '当前没有可输入焦点的元素。' });
      if (args.clearFirst) {
        setInputValueCompat(el, '');
      }
      if (typeof args.text === 'string' && args.text.length > 0) {
        var current = ('value' in el && typeof el.value === 'string') ? el.value : (el.isContentEditable ? (el.textContent || '') : '');
        setInputValueCompat(el, current + args.text);
      }
      var keys = [];
      if (typeof args.key === 'string' && args.key.length > 0) keys.push(args.key);
      if (args.submit) keys.push('Enter');
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var kInit = { key: k, code: k, bubbles: true, cancelable: true };
        el.dispatchEvent(new KeyboardEvent('keydown', kInit));
        el.dispatchEvent(new KeyboardEvent('keypress', kInit));
        el.dispatchEvent(new KeyboardEvent('keyup', kInit));
        if (k === 'Enter' && el.form && typeof el.form.requestSubmit === 'function') {
          try { el.form.requestSubmit(); } catch (_) {}
        }
      }
      return JSON.stringify({ ok: true });
    },
    scroll: function (args) {
      var dx = Number(args.deltaX) || 0;
      var dy = Number(args.deltaY) || 0;
      if (args.selector) {
        var el = document.querySelector(String(args.selector));
        if (!el) return JSON.stringify({ ok: false, error: '未找到可滚动容器：' + args.selector });
        el.scrollBy({ left: dx, top: dy, behavior: 'auto' });
      } else {
        window.scrollBy({ left: dx, top: dy, behavior: 'auto' });
      }
      return JSON.stringify({ ok: true, deltaX: dx, deltaY: dy });
    },
    evalStart: function (token, expr, awaitPromise) {
      try {
        var val = (0, eval)(expr);
        if (awaitPromise && val && (typeof val === 'object' || typeof val === 'function') && typeof val.then === 'function') {
          asyncEvals.set(token, { done: false });
          val.then(function (resolved) {
            asyncEvals.set(token, { done: true, ok: true, value: resolved === undefined ? null : resolved });
          }, function (err) {
            asyncEvals.set(token, { done: true, ok: false, error: err && err.stack ? String(err.stack) : String(err) });
          });
          return JSON.stringify({ done: false });
        }
        return JSON.stringify({ done: true, ok: true, value: val === undefined ? null : val });
      } catch (err) {
        return JSON.stringify({ done: true, ok: false, error: err && err.stack ? String(err.stack) : String(err) });
      }
    },
    evalPoll: function (token) {
      var rec = asyncEvals.get(token);
      if (!rec) return JSON.stringify({ done: true, ok: false, error: 'Async evaluation state lost (page navigated).' });
      if (!rec.done) return JSON.stringify({ done: false });
      asyncEvals.delete(token);
      return JSON.stringify(rec);
    }
  };

  try {
    Object.defineProperty(window, '__agNativeProbe', {
      value: api,
      configurable: false,
      enumerable: false,
      writable: false
    });
  } catch (_) {
    window.__agNativeProbe = api;
  }
})();
"#;

struct NativeTabRecord {
    tab_id: String,
    label: String,
    session_key: String,
    last_used_ms: u64,
    url: String,
    title: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    viewport_width: u32,
    viewport_height: u32,
    console: VecDeque<ConsoleEntry>,
    network: VecDeque<NetworkEntry>,
    network_bodies: HashMap<String, String>,
    last_probe_console_seq: u64,
    last_probe_net_seq: u64,
    last_human_ms: u64,
    picker_active: bool,
}

impl NativeTabRecord {
    fn to_tab_info(&self) -> BrowserTabInfo {
        BrowserTabInfo {
            tab_id: self.tab_id.clone(),
            target_id: self.label.clone(),
            url: self.url.clone(),
            title: self.title.clone(),
            loading: self.loading,
            can_go_back: self.can_go_back,
            can_go_forward: self.can_go_forward,
            viewport_width: self.viewport_width,
            viewport_height: self.viewport_height,
            dpr_x100: 100,
            mobile: false,
            session_key: Some(self.session_key.clone()),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum NativeQuotaDecision {
    HasSpace,
    EvictCrossSession { tab_id: String, session_key: String },
    CurrentSessionFull,
}

fn decide_native_tab_quota(
    tabs: &[NativeTabRecord],
    target_session: &str,
) -> NativeQuotaDecision {
    if tabs.len() < MAX_BROWSER_TABS {
        return NativeQuotaDecision::HasSpace;
    }
    if let Some(victim) = tabs
        .iter()
        .filter(|t| t.session_key != target_session)
        .min_by_key(|t| t.last_used_ms)
    {
        return NativeQuotaDecision::EvictCrossSession {
            tab_id: victim.tab_id.clone(),
            session_key: victim.session_key.clone(),
        };
    }
    NativeQuotaDecision::CurrentSessionFull
}

/// Manages Tauri 2 OS-native child WebViews mounted onto the main AntiCode window.
///
/// Lock order when acquiring multiple locks simultaneously:
/// `tabs` -> `active_session_key` -> `session_active_tabs` -> `active_tab_id`.
pub struct NativeWebviewManager {
    app: StdRwLock<Option<AppHandle>>,
    profile_dir: PathBuf,
    security: BrowserSecurityGuard,
    control_lock: BrowserControlLock,
    tabs: StdRwLock<Vec<NativeTabRecord>>,
    active_session_key: StdRwLock<String>,
    session_active_tabs: StdRwLock<HashMap<String, String>>,
    active_tab_id: StdRwLock<Option<String>>,
    bounds: StdRwLock<NativeBounds>,
    visible: AtomicBool,
    devtools_tx: broadcast::Sender<DevtoolsEvent>,
    next_console_seq: AtomicU64,
    next_network_seq: AtomicU64,
    last_activity_ts: AtomicU64,
    poller_started: AtomicBool,
}

impl NativeWebviewManager {
    pub fn new(
        profile_dir: PathBuf,
        security: BrowserSecurityGuard,
        control_lock: BrowserControlLock,
    ) -> Arc<Self> {
        let (devtools_tx, _) = broadcast::channel(512);
        Arc::new(Self {
            app: StdRwLock::new(None),
            profile_dir,
            security,
            control_lock,
            tabs: StdRwLock::new(Vec::new()),
            active_session_key: StdRwLock::new(DEFAULT_BROWSER_SESSION_KEY.to_owned()),
            session_active_tabs: StdRwLock::new(HashMap::new()),
            active_tab_id: StdRwLock::new(None),
            bounds: StdRwLock::new(NativeBounds::default()),
            visible: AtomicBool::new(false),
            devtools_tx,
            next_console_seq: AtomicU64::new(1),
            next_network_seq: AtomicU64::new(1),
            last_activity_ts: AtomicU64::new(0),
            poller_started: AtomicBool::new(false),
        })
    }

    fn next_activity_ms(&self) -> u64 {
        let now = now_epoch_ms();
        let mut prev = self.last_activity_ts.load(Ordering::Relaxed);
        loop {
            let next = now.max(prev.saturating_add(1));
            match self.last_activity_ts.compare_exchange_weak(
                prev,
                next,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return next,
                Err(cur) => prev = cur,
            }
        }
    }

    fn touch_tab_last_used(&self, tab_id: &str) {
        let now = self.next_activity_ms();
        let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
        if let Some(tab) = guard.iter_mut().find(|t| t.tab_id == tab_id) {
            tab.last_used_ms = now;
        }
    }

    pub fn attach_app_handle(&self, app: AppHandle) {
        if let Ok(mut g) = self.app.write() {
            *g = Some(app);
        }
    }

    pub fn is_supported(&self) -> bool {
        self.app
            .read()
            .ok()
            .and_then(|g| g.as_ref().and_then(|a| a.get_window("main")))
            .is_some()
    }

    pub fn subscribe_devtools(&self) -> broadcast::Receiver<DevtoolsEvent> {
        self.devtools_tx.subscribe()
    }

    fn emit_devtools(&self, ev: DevtoolsEvent) {
        let _ = self.devtools_tx.send(ev);
    }

    fn app_handle(&self) -> Result<AppHandle> {
        self.app
            .read()
            .ok()
            .and_then(|g| g.clone())
            .context("原生浏览器宿主窗口尚未初始化。")
    }

    fn get_webview_for_tab(&self, tab_id: &str) -> Result<Webview> {
        let label = {
            let guard = self.tabs.read().unwrap_or_else(|e| e.into_inner());
            guard
                .iter()
                .find(|t| t.tab_id == tab_id)
                .map(|t| t.label.clone())
        }
        .with_context(|| format!("找不到原生浏览器标签页：{tab_id}"))?;
        let app = self.app_handle()?;
        app.get_webview(&label)
            .with_context(|| format!("原生浏览器视图已关闭：{tab_id}"))
    }

    pub fn active_session_key(&self) -> String {
        self.active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn tab_session_key(&self, tab_id: &str) -> Option<String> {
        self.tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|t| t.tab_id == tab_id)
            .map(|t| t.session_key.clone())
    }

    pub fn list_all_tabs(&self) -> Vec<BrowserTabInfo> {
        self.tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(NativeTabRecord::to_tab_info)
            .collect()
    }

    pub fn list_tabs_for_session(&self, session_key: Option<&str>) -> Vec<BrowserTabInfo> {
        let target = match session_key.map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => s.to_owned(),
            None => self.active_session_key(),
        };
        self.tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|t| t.session_key == target)
            .map(NativeTabRecord::to_tab_info)
            .collect()
    }

    pub fn list_tabs(&self) -> Vec<BrowserTabInfo> {
        self.list_tabs_for_session(None)
    }

    pub fn active_tab_id(&self) -> Option<String> {
        self.active_tab_id
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn active_tab_id_for_session(&self, session_key: &str) -> Option<String> {
        let target = normalize_session_key(Some(session_key));
        let tabs = self.tabs.read().unwrap_or_else(|e| e.into_inner());
        let cur_session = self
            .active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let sess_map = self
            .session_active_tabs
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let active = self.active_tab_id.read().unwrap_or_else(|e| e.into_inner());

        if *cur_session == target
            && let Some(id) = active.as_ref()
            && tabs.iter().any(|t| t.tab_id == *id && t.session_key == target)
        {
            return Some(id.clone());
        }
        if let Some(id) = sess_map.get(&target)
            && tabs.iter().any(|t| t.tab_id == *id && t.session_key == target)
        {
            return Some(id.clone());
        }
        tabs.iter()
            .find(|t| t.session_key == target)
            .map(|t| t.tab_id.clone())
    }

    /// Switches the active chat session, restoring its last selected tab (or `None` for an empty
    /// session) and immediately applying native WebView show/hide visibility without destroying
    /// background sessions' WebViews.
    pub fn set_active_session(&self, session_key: &str) -> (Vec<BrowserTabInfo>, Option<String>) {
        let target = normalize_session_key(Some(session_key));
        let now = self.next_activity_ms();
        let result = {
            let mut tabs = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let mut cur_session = self
                .active_session_key
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self.active_tab_id.write().unwrap_or_else(|e| e.into_inner());

            if let Some(prev_id) = active.as_ref()
                && tabs
                    .iter()
                    .any(|t| t.tab_id == *prev_id && t.session_key == *cur_session)
            {
                sess_map.insert(cur_session.clone(), prev_id.clone());
            }

            *cur_session = target.clone();
            let next_active = sess_map
                .get(&target)
                .filter(|id| tabs.iter().any(|t| t.tab_id == **id && t.session_key == target))
                .cloned()
                .or_else(|| {
                    tabs.iter()
                        .find(|t| t.session_key == target)
                        .map(|t| t.tab_id.clone())
                });

            match &next_active {
                Some(id) => {
                    sess_map.insert(target.clone(), id.clone());
                    if let Some(tab) = tabs.iter_mut().find(|t| t.tab_id == *id) {
                        tab.last_used_ms = now;
                    }
                }
                None => {
                    sess_map.remove(&target);
                }
            }
            *active = next_active.clone();

            let list = tabs
                .iter()
                .filter(|t| t.session_key == target)
                .map(NativeTabRecord::to_tab_info)
                .collect();
            (list, next_active)
        };
        self.apply_visibility_and_bounds();
        result
    }

    /// Migrates all tabs and remembered active tab ownership from `from_key` to `to_key`
    /// (used when a temporary draft chat promotes to a real `cascadeId`).
    pub fn migrate_session(
        &self,
        from_key: &str,
        to_key: &str,
    ) -> (Vec<BrowserTabInfo>, Option<String>) {
        let from = normalize_session_key(Some(from_key));
        let to = normalize_session_key(Some(to_key));
        if from == to {
            return (
                self.list_tabs_for_session(Some(&to)),
                self.active_tab_id_for_session(&to),
            );
        }

        let result = {
            let mut tabs = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let mut cur_session = self
                .active_session_key
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self.active_tab_id.write().unwrap_or_else(|e| e.into_inner());

            let mut first_moved: Option<String> = None;
            for tab in tabs.iter_mut() {
                if tab.session_key == from {
                    tab.session_key = to.clone();
                    if first_moved.is_none() {
                        first_moved = Some(tab.tab_id.clone());
                    }
                }
            }

            let was_active_from = *cur_session == from;
            if was_active_from {
                *cur_session = to.clone();
            }

            let moved_active = sess_map.remove(&from).or(first_moved);
            let existing_to_valid = sess_map
                .get(&to)
                .is_some_and(|id| tabs.iter().any(|t| t.tab_id == *id && t.session_key == to));

            if let Some(ref moved_id) = moved_active
                && (was_active_from || !existing_to_valid)
                && tabs
                    .iter()
                    .any(|t| t.tab_id == *moved_id && t.session_key == to)
            {
                sess_map.insert(to.clone(), moved_id.clone());
            }

            let to_active = sess_map
                .get(&to)
                .filter(|id| tabs.iter().any(|t| t.tab_id == **id && t.session_key == to))
                .cloned()
                .or_else(|| {
                    tabs.iter()
                        .find(|t| t.session_key == to)
                        .map(|t| t.tab_id.clone())
                });

            if let Some(ref id) = to_active {
                sess_map.insert(to.clone(), id.clone());
            } else {
                sess_map.remove(&to);
            }
            if *cur_session == to {
                *active = to_active.clone();
            }

            let list = tabs
                .iter()
                .filter(|t| t.session_key == to)
                .map(NativeTabRecord::to_tab_info)
                .collect();
            (list, to_active)
        };
        self.apply_visibility_and_bounds();
        result
    }

    pub fn get_tab_info(&self, tab_id: &str) -> Option<BrowserTabInfo> {
        self.tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|t| t.tab_id == tab_id)
            .map(NativeTabRecord::to_tab_info)
    }

    fn ensure_poller_started(self: &Arc<Self>) {
        if self.poller_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                let interval = if mgr.has_active_picker() {
                    Duration::from_millis(100)
                } else {
                    PROBE_POLL_INTERVAL
                };
                tokio::time::sleep(interval).await;
                let active_id = match mgr.active_tab_id() {
                    Some(id) => id,
                    None => continue,
                };
                if mgr.list_tabs().is_empty() {
                    continue;
                }
                let _ = mgr.poll_tab_probe(&active_id).await;
            }
        });
    }

    fn has_active_picker(&self) -> bool {
        self.tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|t| t.picker_active)
    }

    pub fn is_element_picker_active(&self, tab_id: &str) -> bool {
        self.tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|t| t.tab_id == tab_id)
            .is_some_and(|t| t.picker_active)
    }

    pub fn active_picker_tab_ids(&self) -> Vec<String> {
        self.tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|t| t.picker_active)
            .map(|t| t.tab_id.clone())
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn insert_test_tab_for_session(&self, tab_id: &str, session_key: &str) {
        tests::insert_test_native_tab(self, tab_id, session_key, 10);
    }

    pub async fn set_element_picker(&self, tab_id: &str, enabled: bool) -> Result<bool> {
        if enabled {
            let script = build_picker_enable_script("native", None);
            let _ = self.eval_json(tab_id, &script).await?;
            {
                let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
                if let Some(tab) = guard.iter_mut().find(|t| t.tab_id == tab_id) {
                    tab.picker_active = true;
                }
            }
            self.emit_devtools(DevtoolsEvent::PickerStateChanged {
                tab_id: tab_id.to_owned(),
                active: true,
            });
            Ok(true)
        } else {
            {
                let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
                if let Some(tab) = guard.iter_mut().find(|t| t.tab_id == tab_id) {
                    tab.picker_active = false;
                }
            }
            let script = build_picker_disable_script(true);
            let _ = self.eval_json(tab_id, &script).await;
            self.emit_devtools(DevtoolsEvent::PickerStateChanged {
                tab_id: tab_id.to_owned(),
                active: false,
            });
            Ok(false)
        }
    }

    /// Creates a new OS-native child WebView tab on the main AntiCode window.
    ///
    /// When `strict_ai_guard` is `true` (MCP tool calls), enforces full L3 DNS + private-network
    /// checks. When `false` (human address-bar or link click), preserves all L3 host/metadata/port
    /// blocks while allowing intranet & proxy TUN navigation.
    pub fn create_tab<'a>(
        self: &'a Arc<Self>,
        url: Option<&'a str>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<BrowserTabInfo>> + Send + 'a>> {
        self.create_tab_with_guard(url, None, false)
    }

    pub fn create_tab_for_session<'a>(
        self: &'a Arc<Self>,
        url: Option<&'a str>,
        session_key: Option<&'a str>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<BrowserTabInfo>> + Send + 'a>> {
        self.create_tab_with_guard(url, session_key, false)
    }

    pub fn create_tab_strict<'a>(
        self: &'a Arc<Self>,
        url: Option<&'a str>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<BrowserTabInfo>> + Send + 'a>> {
        self.create_tab_with_guard(url, None, true)
    }

    pub fn create_tab_strict_for_session<'a>(
        self: &'a Arc<Self>,
        url: Option<&'a str>,
        session_key: Option<&'a str>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<BrowserTabInfo>> + Send + 'a>> {
        self.create_tab_with_guard(url, session_key, true)
    }

    fn create_tab_with_guard<'a>(
        self: &'a Arc<Self>,
        url: Option<&'a str>,
        session_key: Option<&'a str>,
        strict_ai_guard: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<BrowserTabInfo>> + Send + 'a>> {
        Box::pin(async move {
        let raw_url = url
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("about:blank");
        let parsed_url = if strict_ai_guard {
            validate_native_ai_top_level_url(&self.security, raw_url).await?
        } else {
            validate_native_user_top_level_url(&self.security, raw_url)?
        };

        let target_session = match session_key.map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => s.to_owned(),
            None => self.active_session_key(),
        };

        loop {
            let decision = {
                let guard = self.tabs.read().unwrap_or_else(|e| e.into_inner());
                decide_native_tab_quota(&guard, &target_session)
            };
            match decision {
                NativeQuotaDecision::HasSpace => break,
                NativeQuotaDecision::CurrentSessionFull => {
                    bail!("当前会话最多同时打开 {MAX_BROWSER_TABS} 个原生浏览器标签页，请先关闭部分标签页。");
                }
                NativeQuotaDecision::EvictCrossSession {
                    tab_id: victim_id,
                    session_key: victim_session,
                } => {
                    crate::logging::info(&format!(
                        "native browser LRU evicted cross-session tab={victim_id} (session={victim_session}) for session={target_session}"
                    ));
                    self.control_lock.remove_tab(&victim_id);
                    let _ = self.close_tab(&victim_id).await;
                }
            }
        }

        let app = self.app_handle()?;
        let main_window = app
            .get_window("main")
            .context("未找到 AntiCode 主窗口，无法创建原生浏览器视图。")?;

        let short_id = Uuid::new_v4().simple().to_string();
        let tab_id = format!("{NATIVE_TAB_ID_PREFIX}{}", &short_id[..10]);
        let label = format!("{NATIVE_WEBVIEW_LABEL_PREFIX}{}", &short_id[..10]);

        let bounds = *self.bounds.read().unwrap_or_else(|e| e.into_inner());
        let is_current_session = self.active_session_key() == target_session;
        let should_show =
            is_current_session && self.visible.load(Ordering::SeqCst) && bounds.is_renderable();
        let initial_rect = bounds.to_tauri_rect();

        let _ = std::fs::create_dir_all(&self.profile_dir);

        let sec_for_nav = self.security.clone();
        let sec_for_win = self.security.clone();
        let mgr_for_new_win = Arc::clone(self);
        let tab_id_for_new_win = tab_id.clone();
        let app_for_new_win = app.clone();
        let mgr_for_title = Arc::clone(self);
        let tab_id_for_title = tab_id.clone();
        let mgr_for_load = Arc::clone(self);
        let tab_id_for_load = tab_id.clone();
        let label_for_build = label.clone();
        let url_for_build = parsed_url.clone();
        let profile_dir_for_build = self.profile_dir.clone();

        // Construct `WebviewBuilder` inside `spawn_blocking` so non-`Send` builder state never
        // crosses an `.await` point and `Window::add_child`'s main-thread `rx.recv()` never
        // blocks a Tokio worker thread.
        let pos = initial_rect.position;
        let size = initial_rect.size;
        let created_wv = tokio::task::spawn_blocking(move || {
            let mut builder = WebviewBuilder::new(&label_for_build, WebviewUrl::External(url_for_build))
                .data_directory(profile_dir_for_build)
                .profile_identifier(NATIVE_BROWSER_PROFILE_UUID)
                .enable_clipboard_access()
                .accept_first_mouse(true)
                .disable_drag_drop_handler()
                .focused(should_show)
                .initialization_script(NATIVE_PROBE_INIT_SCRIPT)
                .on_navigation(move |nav_url| match validate_native_webview_navigation(&sec_for_nav, nav_url) {
                    Ok(()) => true,
                    Err(reason) => {
                        crate::logging::info(&format!(
                            "native browser blocked navigation scheme={} host={:?}: {reason}",
                            nav_url.scheme(),
                            nav_url.host_str()
                        ));
                        false
                    }
                })
                .on_new_window(move |target_url, _features| {
                    let url_str = target_url.to_string();
                    if url_str.eq_ignore_ascii_case("about:blank") {
                        return NewWindowResponse::Deny;
                    }
                    match validate_native_user_top_level_url(&sec_for_win, &url_str) {
                        Ok(_) => {
                            let mgr = Arc::clone(&mgr_for_new_win);
                            let parent_tab = tab_id_for_new_win.clone();
                            let app_emit = app_for_new_win.clone();
                            tauri::async_runtime::spawn(async move {
                                let parent_session = mgr.tab_session_key(&parent_tab);
                                match mgr
                                    .create_tab_with_guard(
                                        Some(&url_str),
                                        parent_session.as_deref(),
                                        false,
                                    )
                                    .await
                                {
                                    Ok(_) => {}
                                    Err(_) => {
                                        // Fallback when tab cap is reached: open in current tab so clicks never stall.
                                        if let Err(nav_err) = mgr
                                            .navigate_tab_with_guard(&parent_tab, "goto", Some(&url_str), false)
                                            .await
                                        {
                                            crate::logging::info(&format!(
                                                "native browser new_window fallback navigate failed: {nav_err:#}"
                                            ));
                                            let _ = app_emit.emit(
                                                "browser-native-notice",
                                                json!({ "message": format!("{nav_err:#}"), "kind": "error" }),
                                            );
                                        }
                                    }
                                }
                            });
                        }
                        Err(err) => {
                            crate::logging::info(&format!(
                                "native browser blocked new_window scheme={} host={:?}: {err:#}",
                                target_url.scheme(),
                                target_url.host_str()
                            ));
                            let _ = app_for_new_win.emit(
                                "browser-native-notice",
                                json!({ "message": format!("{err:#}"), "kind": "error" }),
                            );
                        }
                    }
                    NewWindowResponse::Deny
                })
                .on_document_title_changed(move |_wv, title| {
                    mgr_for_title.update_tab_title(&tab_id_for_title, title);
                })
                .on_page_load(move |_wv, payload| {
                    let loading = matches!(payload.event(), PageLoadEvent::Started);
                    mgr_for_load.update_tab_load_state(
                        &tab_id_for_load,
                        payload.url().as_str().to_owned(),
                        loading,
                    );
                });
            if let Some(ua) = native_webview_user_agent() {
                builder = builder.user_agent(ua);
            }
            main_window.add_child(builder, pos, size)
        })
        .await
        .context("Native webview creation task cancelled")??;

        let used_ms = self.next_activity_ms();
        let record = NativeTabRecord {
            tab_id: tab_id.clone(),
            label: label.clone(),
            session_key: target_session.clone(),
            last_used_ms: used_ms,
            url: parsed_url.to_string(),
            title: String::new(),
            loading: parsed_url.as_str() != "about:blank",
            can_go_back: false,
            can_go_forward: false,
            viewport_width: bounds.width.round().max(40.0) as u32,
            viewport_height: bounds.height.round().max(40.0) as u32,
            console: VecDeque::new(),
            network: VecDeque::new(),
            network_bodies: HashMap::new(),
            last_probe_console_seq: 0,
            last_probe_net_seq: 0,
            last_human_ms: 0,
            picker_active: false,
        };
        let view = record.to_tab_info();

        {
            let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let cur_session = self
                .active_session_key
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self.active_tab_id.write().unwrap_or_else(|e| e.into_inner());
            guard.push(record);
            sess_map.insert(target_session.clone(), tab_id.clone());
            if *cur_session == target_session {
                *active = Some(tab_id.clone());
            }
        }

        if !should_show {
            let _ = created_wv.hide();
        }
        self.apply_visibility_and_bounds();
        self.ensure_poller_started();
        self.emit_devtools(DevtoolsEvent::TabUpdated { tab: view.clone() });
        let _ = app.emit(
            "browser-native-tab-activity",
            json!({
                "tabId": view.tab_id,
                "url": view.url,
                "sessionKey": view.session_key,
            }),
        );
        Ok(view)
        })
    }

    pub async fn activate_tab(&self, tab_id: &str) -> Result<BrowserTabInfo> {
        let now = self.next_activity_ms();
        let info = {
            let mut tabs = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let cur_session = self
                .active_session_key
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self.active_tab_id.write().unwrap_or_else(|e| e.into_inner());

            let tab = tabs
                .iter_mut()
                .find(|t| t.tab_id == tab_id)
                .with_context(|| format!("找不到原生浏览器标签页：{tab_id}"))?;
            tab.last_used_ms = now;
            let tab_session = tab.session_key.clone();
            sess_map.insert(tab_session.clone(), tab_id.to_owned());
            if *cur_session == tab_session {
                *active = Some(tab_id.to_owned());
            }
            tab.to_tab_info()
        };
        self.apply_visibility_and_bounds();
        self.emit_devtools(DevtoolsEvent::TabUpdated { tab: info.clone() });
        Ok(info)
    }

    pub async fn close_tab(&self, tab_id: &str) -> Result<()> {
        let (removed_label, removed_session, was_picker_active, next_active_in_current_session) = {
            let mut tabs = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let Some(pos) = tabs.iter().position(|t| t.tab_id == tab_id) else {
                return Ok(());
            };
            let removed = tabs.remove(pos);
            let removed_label = removed.label;
            let removed_session = removed.session_key;
            let was_picker_active = removed.picker_active;

            let cur_session = self
                .active_session_key
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self.active_tab_id.write().unwrap_or_else(|e| e.into_inner());

            let fallback_in_session = tabs
                .iter()
                .find(|t| t.session_key == removed_session)
                .map(|t| t.tab_id.clone());

            let sess_next =
                if sess_map.get(&removed_session).map(String::as_str) == Some(tab_id) {
                    match &fallback_in_session {
                        Some(id) => {
                            sess_map.insert(removed_session.clone(), id.clone());
                            Some(id.clone())
                        }
                        None => {
                            sess_map.remove(&removed_session);
                            None
                        }
                    }
                } else {
                    let still_valid = sess_map.get(&removed_session).is_some_and(|id| {
                        tabs.iter()
                            .any(|t| t.tab_id == *id && t.session_key == removed_session)
                    });
                    if still_valid {
                        sess_map.get(&removed_session).cloned()
                    } else if let Some(id) = &fallback_in_session {
                        sess_map.insert(removed_session.clone(), id.clone());
                        Some(id.clone())
                    } else {
                        sess_map.remove(&removed_session);
                        None
                    }
                };

            if active.as_deref() == Some(tab_id) {
                if *cur_session == removed_session {
                    *active = sess_next.clone();
                } else {
                    *active = sess_map
                        .get(cur_session.as_str())
                        .filter(|id| {
                            tabs.iter()
                                .any(|t| t.tab_id == **id && t.session_key == *cur_session)
                        })
                        .cloned()
                        .or_else(|| {
                            tabs.iter()
                                .find(|t| t.session_key == *cur_session)
                                .map(|t| t.tab_id.clone())
                        });
                }
            }

            let next_for_emit = if *cur_session == removed_session {
                sess_next
            } else {
                None
            };
            (removed_label, removed_session, was_picker_active, next_for_emit)
        };

        if let Ok(app) = self.app_handle()
            && let Some(wv) = app.get_webview(&removed_label)
        {
            let _ = wv.close();
        }

        self.apply_visibility_and_bounds();
        if was_picker_active {
            self.emit_devtools(DevtoolsEvent::PickerStateChanged {
                tab_id: tab_id.to_owned(),
                active: false,
            });
        }
        self.emit_devtools(DevtoolsEvent::TabClosed {
            tab_id: tab_id.to_owned(),
            session_key: Some(removed_session),
        });
        if let Some(next_id) = next_active_in_current_session
            && let Some(info) = self.get_tab_info(&next_id)
        {
            self.emit_devtools(DevtoolsEvent::TabUpdated { tab: info });
        }
        Ok(())
    }

    pub async fn navigate_tab(
        &self,
        tab_id: &str,
        action: &str,
        url: Option<&str>,
    ) -> Result<BrowserTabInfo> {
        self.navigate_tab_with_guard(tab_id, action, url, false)
            .await
    }

    pub async fn navigate_tab_strict(
        &self,
        tab_id: &str,
        action: &str,
        url: Option<&str>,
    ) -> Result<BrowserTabInfo> {
        self.navigate_tab_with_guard(tab_id, action, url, true)
            .await
    }

    async fn navigate_tab_with_guard(
        &self,
        tab_id: &str,
        action: &str,
        url: Option<&str>,
        strict_ai_guard: bool,
    ) -> Result<BrowserTabInfo> {
        let wv = self.get_webview_for_tab(tab_id)?;
        let norm = action.trim().to_ascii_lowercase();
        match norm.as_str() {
            "goto" | "" => {
                let raw_url = url
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .context("缺少目标网址。")?;
                let parsed = if strict_ai_guard {
                    validate_native_ai_top_level_url(&self.security, raw_url).await?
                } else {
                    validate_native_user_top_level_url(&self.security, raw_url)?
                };
                wv.navigate(parsed.clone())
                    .context("原生浏览器导航失败。")?;
                self.update_tab_load_state(tab_id, parsed.to_string(), true);
            }
            "reload" | "hardreload" | "hard_reload" => {
                wv.reload().context("原生浏览器刷新失败。")?;
                self.mark_tab_loading(tab_id, true);
            }
            "back" => {
                let _ = wv.eval("window.history.back()");
            }
            "forward" => {
                let _ = wv.eval("window.history.forward()");
            }
            "stop" => {
                let _ = wv.eval("window.stop()");
                self.mark_tab_loading(tab_id, false);
            }
            other => bail!("不支持的导航动作：'{other}'"),
        }
        self.touch_tab_last_used(tab_id);
        self.get_tab_info(tab_id)
            .with_context(|| format!("找不到原生浏览器标签页：{tab_id}"))
    }

    /// Updates logical bounds and visibility for the embedded OS child WebViews.
    pub fn sync_bounds(&self, bounds: NativeBounds, visible: bool) {
        {
            let mut g = self.bounds.write().unwrap_or_else(|e| e.into_inner());
            if bounds.is_renderable() {
                *g = bounds;
            }
        }
        self.visible.store(visible, Ordering::SeqCst);
        self.apply_visibility_and_bounds();
    }

    pub fn set_visible(&self, visible: bool) {
        self.visible.store(visible, Ordering::SeqCst);
        self.apply_visibility_and_bounds();
    }

    /// Computes which single native tab ID (if any) should be shown on screen right now.
    /// Returns `None` whenever the panel is hidden, bounds are unrenderable, or the active session
    /// has no active tab — guaranteeing all native child WebViews are hidden.
    fn compute_visible_tab_id(&self) -> Option<String> {
        let visible = self.visible.load(Ordering::SeqCst);
        let bounds = *self.bounds.read().unwrap_or_else(|e| e.into_inner());
        if !visible || !bounds.is_renderable() {
            return None;
        }
        let tabs = self.tabs.read().unwrap_or_else(|e| e.into_inner());
        let cur_session = self
            .active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let active = self.active_tab_id.read().unwrap_or_else(|e| e.into_inner());
        let active_id = active.as_deref()?;
        if tabs
            .iter()
            .any(|t| t.tab_id == active_id && t.session_key == *cur_session)
        {
            Some(active_id.to_owned())
        } else {
            None
        }
    }

    fn apply_visibility_and_bounds(&self) {
        let Ok(app) = self.app_handle() else {
            return;
        };
        let bounds = *self.bounds.read().unwrap_or_else(|e| e.into_inner());
        let visible_tab_id = self.compute_visible_tab_id();
        let rect = bounds.to_tauri_rect();

        let entries: Vec<(String, String)> = {
            let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            if bounds.is_renderable() {
                for tab in guard.iter_mut() {
                    tab.viewport_width = bounds.width.round() as u32;
                    tab.viewport_height = bounds.height.round() as u32;
                }
            }
            guard
                .iter()
                .map(|t| (t.tab_id.clone(), t.label.clone()))
                .collect()
        };

        for (tid, label) in entries {
            let Some(wv) = app.get_webview(&label) else {
                continue;
            };
            if visible_tab_id.as_deref() == Some(tid.as_str()) {
                let _ = wv.set_bounds(rect);
                let _ = wv.show();
            } else {
                let _ = wv.hide();
            }
        }
    }

    /// Opens the OS-native Web Inspector / DevTools window for the given (or active) tab.
    pub fn open_devtools(&self, tab_id: Option<&str>) -> Result<()> {
        let target = tab_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| self.active_tab_id())
            .context("当前没有打开的原生浏览器标签页。")?;
        let wv = self.get_webview_for_tab(&target)?;
        wv.open_devtools();
        Ok(())
    }

    fn clear_cache_dirs_on_disk(&self) -> (u64, u64) {
        if !self.profile_dir.exists() {
            return (0, 0);
        }
        let before = dir_size_bytes(&self.profile_dir);
        for rel in [
            "Cache",
            "Code Cache",
            "GPUCache",
            "WebKitCache",
            "Default/Cache",
            "Default/Code Cache",
            "Default/GPUCache",
            "EBWebView/Default/Cache",
            "EBWebView/Default/Code Cache",
            "EBWebView/Default/GPUCache",
        ] {
            let candidate = self.profile_dir.join(rel);
            if let Ok(meta) = std::fs::symlink_metadata(&candidate)
                && !meta.file_type().is_symlink()
                && meta.is_dir()
                && let Err(err) = std::fs::remove_dir_all(&candidate)
            {
                crate::logging::info(&format!(
                    "native browser cache subdir cleanup skipped ({}): {err:#}",
                    candidate.display()
                ));
            }
        }
        let after = dir_size_bytes(&self.profile_dir);
        (before.saturating_sub(after), after)
    }

    fn clear_profile_dir_on_disk(&self) -> (u64, u64) {
        if !self.profile_dir.exists() {
            return (0, 0);
        }
        let before = dir_size_bytes(&self.profile_dir);
        if let Err(err) = std::fs::remove_dir_all(&self.profile_dir) {
            crate::logging::info(&format!(
                "native browser profile dir reset skipped ({}): {err:#}",
                self.profile_dir.display()
            ));
        }
        let _ = std::fs::create_dir_all(&self.profile_dir);
        let after = dir_size_bytes(&self.profile_dir);
        (before.saturating_sub(after), after)
    }

    pub async fn clear_browsing_data(&self, mode: ProfileClearMode) -> Result<ProfileClearResult> {
        // `ProfileClearMode::Cache` promises to preserve login state (Cookies / localStorage /
        // IndexedDB). Because `Webview::clear_all_browsing_data()` wipes ALL site data including
        // cookies on macOS WKWebView / WebView2 / WebKitGTK, we NEVER invoke it in `Cache` mode
        // and instead prune only pure on-disk cache subdirectories.
        if !should_clear_all_native_webview_data(mode) {
            let (cleared_bytes, remaining_bytes) = self.clear_cache_dirs_on_disk();
            return Ok(ProfileClearResult {
                mode,
                cleared_bytes,
                remaining_bytes,
            });
        }

        let labels: Vec<String> = self
            .tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|t| t.label.clone())
            .collect();
        if !labels.is_empty() {
            if let Ok(app) = self.app_handle() {
                for label in labels {
                    if let Some(wv) = app.get_webview(&label) {
                        let _ = wv.clear_all_browsing_data();
                    }
                }
            }
            return Ok(ProfileClearResult {
                mode,
                cleared_bytes: 0,
                remaining_bytes: dir_size_bytes(&self.profile_dir),
            });
        }

        // Full reset with zero active native tabs: spin up a short-lived hidden child WebView
        // sharing the exact same `profile_dir` + `NATIVE_BROWSER_PROFILE_UUID` so macOS
        // WKWebsiteDataStore / WebView2 / WebKitGTK cookies, storage, and caches are flushed even
        // when no tabs are currently open.
        if let Ok(app) = self.app_handle()
            && let Some(main_window) = app.get_window("main")
        {
            let profile_dir = self.profile_dir.clone();
            let temp_label = format!(
                "{NATIVE_WEBVIEW_LABEL_PREFIX}clear-{}",
                &Uuid::new_v4().simple().to_string()[..10]
            );
            let _ = tokio::task::spawn_blocking(move || {
                let _ = std::fs::create_dir_all(&profile_dir);
                let Ok(blank_url) = Url::parse("about:blank") else {
                    return;
                };
                let builder = WebviewBuilder::new(&temp_label, WebviewUrl::External(blank_url))
                    .data_directory(profile_dir)
                    .profile_identifier(NATIVE_BROWSER_PROFILE_UUID)
                    .focused(false);
                let pos: tauri::Position = LogicalPosition::new(0.0, 0.0).into();
                let size: tauri::Size = LogicalSize::new(40.0, 40.0).into();
                match main_window.add_child(builder, pos, size) {
                    Ok(wv) => {
                        let _ = wv.hide();
                        if let Err(err) = wv.clear_all_browsing_data() {
                            crate::logging::info(&format!(
                                "native browser zero-tab clear_all_browsing_data failed: {err:#}"
                            ));
                        }
                        let _ = wv.close();
                    }
                    Err(err) => {
                        crate::logging::info(&format!(
                            "native browser zero-tab transient webview creation failed: {err:#}"
                        ));
                    }
                }
            })
            .await;
        }

        // On full reset with zero open native tabs (re-checked to avoid racing with newly opened
        // tabs), also wipe and recreate the on-disk profile directory cleanly.
        let (cleared_bytes, remaining_bytes) = if self
            .tabs
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
        {
            self.clear_profile_dir_on_disk()
        } else {
            (0, dir_size_bytes(&self.profile_dir))
        };

        Ok(ProfileClearResult {
            mode,
            cleared_bytes,
            remaining_bytes,
        })
    }

    pub fn shutdown_all(&self) {
        let labels: Vec<String> = {
            let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let mut sess_map = self
                .session_active_tabs
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let mut active = self.active_tab_id.write().unwrap_or_else(|e| e.into_inner());
            sess_map.clear();
            *active = None;
            guard.drain(..).map(|t| t.label).collect()
        };
        if let Ok(app) = self.app_handle() {
            for label in labels {
                if let Some(wv) = app.get_webview(&label) {
                    let _ = wv.close();
                }
            }
        }
    }

    fn update_tab_title(&self, tab_id: &str, title: String) {
        let updated = {
            let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let Some(tab) = guard.iter_mut().find(|t| t.tab_id == tab_id) else {
                return;
            };
            if tab.title == title {
                return;
            }
            tab.title = title;
            tab.to_tab_info()
        };
        self.emit_devtools(DevtoolsEvent::TabUpdated { tab: updated });
    }

    fn update_tab_load_state(&self, tab_id: &str, url: String, loading: bool) {
        let (updated, cleared_picker) = {
            let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let Some(tab) = guard.iter_mut().find(|t| t.tab_id == tab_id) else {
                return;
            };
            let url_changed = tab.url != url;
            let mut cleared_picker = false;
            tab.url = url;
            tab.loading = loading;
            if url_changed {
                // Page navigated: probe counters and picker overlay reset on the new document.
                tab.last_probe_console_seq = 0;
                tab.last_probe_net_seq = 0;
                if tab.picker_active {
                    tab.picker_active = false;
                    cleared_picker = true;
                }
            }
            (tab.to_tab_info(), cleared_picker)
        };
        if cleared_picker {
            self.emit_devtools(DevtoolsEvent::PickerStateChanged {
                tab_id: tab_id.to_owned(),
                active: false,
            });
        }
        self.emit_devtools(DevtoolsEvent::TabUpdated { tab: updated });
    }

    fn mark_tab_loading(&self, tab_id: &str, loading: bool) {
        let updated = {
            let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let Some(tab) = guard.iter_mut().find(|t| t.tab_id == tab_id) else {
                return;
            };
            tab.loading = loading;
            tab.to_tab_info()
        };
        self.emit_devtools(DevtoolsEvent::TabUpdated { tab: updated });
    }

    // -----------------------------------------------------------------------
    // Probe JS Evaluation & Incremental Telemetry Polling
    // -----------------------------------------------------------------------

    async fn eval_json(&self, tab_id: &str, script: &str) -> Result<Value> {
        let wv = self.get_webview_for_tab(tab_id)?;
        let (tx, rx) = tokio::sync::oneshot::channel::<String>();
        let tx_cell = Arc::new(StdMutex::new(Some(tx)));
        wv.eval_with_callback(script, move |raw| {
            if let Ok(mut guard) = tx_cell.lock()
                && let Some(sender) = guard.take()
            {
                let _ = sender.send(raw);
            }
        })
        .context("Failed dispatching script to native browser webview")?;

        let raw = timeout(EVAL_TIMEOUT, rx)
            .await
            .context("原生浏览器脚本执行超时。")?
            .context("原生浏览器视图在返回结果前已关闭。")?;
        parse_eval_callback_json(&raw)
    }

    /// Pulls incremental Console/Network/Metadata from the page probe into host ring buffers.
    pub async fn poll_tab_probe(&self, tab_id: &str) -> Result<()> {
        let (since_c, since_n) = {
            let guard = self.tabs.read().unwrap_or_else(|e| e.into_inner());
            let Some(tab) = guard.iter().find(|t| t.tab_id == tab_id) else {
                return Ok(());
            };
            (tab.last_probe_console_seq, tab.last_probe_net_seq)
        };

        let script = format!(
            "window.__agNativeProbe ? window.__agNativeProbe.drain({since_c}, {since_n}) : null"
        );
        let payload = match self.eval_json(tab_id, &script).await {
            Ok(val) if val.is_object() => val,
            _ => return Ok(()),
        };
        self.apply_probe_payload(tab_id, &payload);
        Ok(())
    }

    fn apply_probe_payload(&self, tab_id: &str, payload: &Value) {
        let mut events_to_emit = Vec::new();
        let mut human_interacted = false;
        {
            let mut guard = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let Some(tab) = guard.iter_mut().find(|t| t.tab_id == tab_id) else {
                return;
            };

            let mut meta_changed = false;
            if let Some(u) = payload.get("url").and_then(Value::as_str)
                && !u.is_empty()
                && tab.url != u
            {
                tab.url = u.to_owned();
                meta_changed = true;
            }
            if let Some(t) = payload.get("title").and_then(Value::as_str)
                && tab.title != t
            {
                tab.title = t.to_owned();
                meta_changed = true;
            }
            if let Some(loading) = payload.get("loading").and_then(Value::as_bool)
                && tab.loading != loading
            {
                tab.loading = loading;
                meta_changed = true;
            }
            if let Some(hlen) = payload.get("historyLength").and_then(Value::as_u64) {
                let can_back = hlen > 1;
                if tab.can_go_back != can_back {
                    tab.can_go_back = can_back;
                    meta_changed = true;
                }
            }
            if let Some(hms) = payload.get("humanInteractionMs").and_then(Value::as_u64)
                && hms > tab.last_human_ms
            {
                tab.last_human_ms = hms;
                tab.last_used_ms = self.next_activity_ms();
                human_interacted = true;
            }

            if meta_changed {
                events_to_emit.push(DevtoolsEvent::TabUpdated {
                    tab: tab.to_tab_info(),
                });
            }

            let mut saw_picker_state_false = false;
            if let Some(picker_items) = payload.get("pickerEvents").and_then(Value::as_array) {
                for item in picker_items {
                    let Some(ev) = parse_picker_event_value(item) else {
                        continue;
                    };
                    match ev {
                        PickerScriptEvent::ElementPicked(element) => {
                            tab.picker_active = false;
                            events_to_emit.push(DevtoolsEvent::ElementPicked {
                                tab_id: tab_id.to_owned(),
                                element,
                            });
                        }
                        PickerScriptEvent::PickerStateChanged(active) => {
                            tab.picker_active = active;
                            if !active {
                                if saw_picker_state_false {
                                    continue;
                                }
                                saw_picker_state_false = true;
                            }
                            events_to_emit.push(DevtoolsEvent::PickerStateChanged {
                                tab_id: tab_id.to_owned(),
                                active,
                            });
                        }
                    }
                }
            }
            if tab.picker_active
                && payload.get("pickerActive").and_then(Value::as_bool) == Some(false)
                && !saw_picker_state_false
            {
                tab.picker_active = false;
                events_to_emit.push(DevtoolsEvent::PickerStateChanged {
                    tab_id: tab_id.to_owned(),
                    active: false,
                });
            }

            if let Some(items) = payload.get("console").and_then(Value::as_array) {
                for item in items {
                    let pseq = item.get("seq").and_then(Value::as_u64).unwrap_or(0);
                    if pseq <= tab.last_probe_console_seq {
                        continue;
                    }
                    tab.last_probe_console_seq = pseq;
                    let host_seq = self.next_console_seq.fetch_add(1, Ordering::Relaxed);
                    let entry = ConsoleEntry {
                        seq: host_seq,
                        tab_id: tab_id.to_owned(),
                        level: item
                            .get("level")
                            .and_then(Value::as_str)
                            .unwrap_or("log")
                            .to_owned(),
                        text: redact_secret_text(
                            item.get("text").and_then(Value::as_str).unwrap_or(""),
                        ),
                        source_url: item
                            .get("sourceUrl")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        line_number: item
                            .get("lineNumber")
                            .and_then(Value::as_u64)
                            .map(|v| v as u32),
                        stack_frames: item
                            .get("stack")
                            .and_then(Value::as_str)
                            .map(|s| s.lines().map(str::to_owned).collect())
                            .unwrap_or_default(),
                        timestamp_ms: item
                            .get("timestampMs")
                            .and_then(Value::as_u64)
                            .unwrap_or_else(now_epoch_ms),
                    };
                    if tab.console.len() >= CONSOLE_BUFFER_CAP {
                        tab.console.pop_front();
                    }
                    tab.console.push_back(entry.clone());
                    events_to_emit.push(DevtoolsEvent::Console { entry });
                }
            }

            if let Some(items) = payload.get("network").and_then(Value::as_array) {
                for item in items {
                    let pseq = item.get("seq").and_then(Value::as_u64).unwrap_or(0);
                    if pseq <= tab.last_probe_net_seq {
                        continue;
                    }
                    tab.last_probe_net_seq = pseq;
                    let host_seq = self.next_network_seq.fetch_add(1, Ordering::Relaxed);
                    let req_headers = extract_string_map(item.get("requestHeaders"));
                    let res_headers = extract_string_map(item.get("responseHeaders"));
                    let entry = NetworkEntry {
                        seq: host_seq,
                        tab_id: tab_id.to_owned(),
                        request_id: item
                            .get("requestId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        url: item
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        method: item
                            .get("method")
                            .and_then(Value::as_str)
                            .unwrap_or("GET")
                            .to_owned(),
                        resource_type: item
                            .get("resourceType")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        status: item
                            .get("status")
                            .and_then(Value::as_u64)
                            .map(|v| v.min(u16::MAX as u64) as u16),
                        status_text: item
                            .get("statusText")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        mime_type: item
                            .get("mimeType")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        request_headers: redact_headers(&req_headers),
                        response_headers: redact_headers(&res_headers),
                        started_at_ms: item
                            .get("startedAtMs")
                            .and_then(Value::as_u64)
                            .unwrap_or_else(now_epoch_ms),
                        duration_ms: item.get("durationMs").and_then(Value::as_u64),
                        encoded_data_length: item
                            .get("encodedDataLength")
                            .and_then(Value::as_u64)
                            .unwrap_or(0),
                        failed_error: item
                            .get("failedError")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    };
                    if tab.network.len() >= NETWORK_BUFFER_CAP
                        && let Some(evicted) = tab.network.pop_front()
                    {
                        tab.network_bodies.remove(&evicted.request_id);
                    }
                    tab.network.push_back(entry.clone());
                    events_to_emit.push(DevtoolsEvent::Network { entry });
                }
            }
        }

        if human_interacted {
            self.control_lock
                .auto_preempt_if_ai_controlling(tab_id, "local-desktop");
        }
        for ev in events_to_emit {
            self.emit_devtools(ev);
        }
    }

    pub fn console_entries(
        &self,
        tab_id: &str,
        level: Option<&str>,
        since_seq: u64,
        limit: usize,
    ) -> Vec<ConsoleEntry> {
        let guard = self.tabs.read().unwrap_or_else(|e| e.into_inner());
        let Some(tab) = guard.iter().find(|t| t.tab_id == tab_id) else {
            return Vec::new();
        };
        let level_filter = level
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            .map(str::to_ascii_lowercase);
        let mut out: Vec<ConsoleEntry> = tab
            .console
            .iter()
            .filter(|e| e.seq > since_seq)
            .filter(|e| {
                level_filter
                    .as_ref()
                    .is_none_or(|lvl| e.level.eq_ignore_ascii_case(lvl))
            })
            .cloned()
            .collect();
        if out.len() > limit {
            out.drain(..out.len() - limit);
        }
        out
    }

    pub fn network_entries(
        &self,
        tab_id: &str,
        url_filter: Option<&str>,
        status_filter: Option<u16>,
        limit: usize,
    ) -> Vec<NetworkEntry> {
        let guard = self.tabs.read().unwrap_or_else(|e| e.into_inner());
        let Some(tab) = guard.iter().find(|t| t.tab_id == tab_id) else {
            return Vec::new();
        };
        let url_needle = url_filter
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);
        let mut out: Vec<NetworkEntry> = tab
            .network
            .iter()
            .filter(|e| {
                url_needle
                    .as_ref()
                    .is_none_or(|needle| e.url.to_ascii_lowercase().contains(needle))
            })
            .filter(|e| status_filter.is_none_or(|st| e.status == Some(st)))
            .cloned()
            .collect();
        if out.len() > limit {
            out.drain(..out.len() - limit);
        }
        out
    }

    pub async fn get_network_response_body(
        &self,
        tab_id: &str,
        request_id: &str,
        max_bytes: usize,
    ) -> Result<NetworkBodyResult> {
        let req_q = serde_json::to_string(request_id)?;
        let script = format!(
            "window.__agNativeProbe ? window.__agNativeProbe.getNetBody({req_q}) : JSON.stringify({{found:false,body:''}})"
        );
        let val = self.eval_json(tab_id, &script).await?;
        let raw_body = val
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let total_bytes = raw_body.len();
        let cap = max_bytes.min(MAX_RESPONSE_BODY_BYTES);
        let truncated = total_bytes > cap;
        let body = if truncated {
            truncate_utf8(&raw_body, cap)
        } else {
            raw_body
        };
        Ok(NetworkBodyResult {
            request_id: request_id.to_owned(),
            body,
            base64_encoded: false,
            truncated,
            total_bytes,
        })
    }

    // -----------------------------------------------------------------------
    // 13-Tool MCP Execution Against Native Child WebView
    // -----------------------------------------------------------------------

    pub async fn resolve_or_create_tab(
        self: &Arc<Self>,
        requested_tab_id: Option<&str>,
    ) -> Result<String> {
        if let Some(id) = requested_tab_id.map(str::trim).filter(|s| !s.is_empty()) {
            let all_tabs = self.list_all_tabs();
            if all_tabs.iter().any(|t| t.tab_id == id) {
                return Ok(id.to_owned());
            }
            bail!("找不到指定的原生浏览器标签页：'{id}'");
        }
        let session_tabs = self.list_tabs_for_session(None);
        if let Some(active) = self.active_tab_id()
            && session_tabs.iter().any(|t| t.tab_id == active)
        {
            return Ok(active);
        }
        if let Some(first) = session_tabs.first() {
            return Ok(first.tab_id.clone());
        }
        let created = self
            .create_tab_for_session(Some("about:blank"), None)
            .await?;
        Ok(created.tab_id)
    }

    pub async fn execute_mcp_tool(
        self: &Arc<Self>,
        tab_id: &str,
        tool_name: &str,
        args: &Value,
    ) -> Result<Value> {
        let _ = self.poll_tab_probe(tab_id).await;
        match tool_name {
            "browser_state" => {
                let session_key = self.active_session_key();
                let tabs = self.list_tabs_for_session(Some(&session_key));
                let active_tab_id = self.active_tab_id();
                let current = self.get_tab_info(tab_id);
                Ok(text_tool_result(json!({
                    "engine": "native",
                    "engineLabel": native_engine_platform_label(),
                    "sessionKey": session_key,
                    "activeTabId": active_tab_id,
                    "currentTab": current,
                    "tabs": tabs,
                })))
            }

            "browser_snapshot" => {
                let interactive_only = args
                    .get("interactiveOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let max_nodes = args
                    .get("maxNodes")
                    .and_then(Value::as_u64)
                    .unwrap_or(200)
                    .clamp(10, 500);
                let script = format!(
                    "window.__agNativeProbe ? window.__agNativeProbe.snapshot({interactive_only}, {max_nodes}) : null"
                );
                let mut res = self.eval_json(tab_id, &script).await?;
                if let Some(nodes) = res.get_mut("nodes").and_then(Value::as_array_mut) {
                    for node in nodes.iter_mut() {
                        if let Some(name) = node.get("name").and_then(Value::as_str) {
                            node["name"] = Value::String(redact_secret_text(name));
                        }
                        if let Some(val) = node.get("value").and_then(Value::as_str)
                            && val != "[REDACTED_PASSWORD]"
                        {
                            node["value"] = Value::String(redact_secret_text(val));
                        }
                    }
                }
                if let Some(obj) = res.as_object_mut() {
                    obj.insert("tabId".to_owned(), Value::String(tab_id.to_owned()));
                    obj.insert("engine".to_owned(), Value::String("native".to_owned()));
                }
                Ok(text_tool_result(res))
            }

            "browser_dom_query" => {
                let selector = args
                    .get("selector")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .context("browser_dom_query requires non-empty 'selector'.")?;
                let mode = args.get("mode").and_then(Value::as_str).unwrap_or("text");
                let limit = args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(10)
                    .clamp(1, 50);
                let max_chars = args
                    .get("maxChars")
                    .and_then(Value::as_u64)
                    .unwrap_or(8000)
                    .clamp(256, 32768) as usize;
                let sel_q = serde_json::to_string(selector)?;
                let mode_q = serde_json::to_string(mode)?;
                let script = format!(
                    "window.__agNativeProbe ? window.__agNativeProbe.domQuery({sel_q}, {mode_q}, {limit}) : null"
                );
                let res = self.eval_json(tab_id, &script).await?;
                if res.get("ok").and_then(Value::as_bool) == Some(false) {
                    bail!(
                        "{}",
                        res.get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("DOM query failed")
                    );
                }
                let value = res.get("value").cloned().unwrap_or(json!([]));
                let raw_str = serde_json::to_string_pretty(&value)?;
                let safe = truncate_utf8(&redact_secret_text(&raw_str), max_chars);
                Ok(json!({ "content": [{ "type": "text", "text": safe }] }))
            }

            "browser_wait" => {
                let selector = args.get("selector").and_then(Value::as_str);
                let text = args.get("text").and_then(Value::as_str);
                let url_contains = args.get("urlContains").and_then(Value::as_str);
                let idle_ms = args.get("networkIdleMs").and_then(Value::as_u64);
                let timeout_ms = args
                    .get("timeoutMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(5000)
                    .clamp(100, 30_000);

                if selector.is_none() && text.is_none() && url_contains.is_none() {
                    tokio::time::sleep(Duration::from_millis(
                        idle_ms.unwrap_or(500).min(timeout_ms),
                    ))
                    .await;
                    let _ = self.poll_tab_probe(tab_id).await;
                    return Ok(text_tool_result(json!({
                        "matched": true,
                        "tab": self.get_tab_info(tab_id),
                    })));
                }

                let sel_q = serde_json::to_string(&selector)?;
                let txt_q = serde_json::to_string(&text)?;
                let url_q = serde_json::to_string(&url_contains)?;
                let check_js = format!(
                    "window.__agNativeProbe ? window.__agNativeProbe.waitCheck({sel_q}, {txt_q}, {url_q}) : null"
                );
                let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
                let mut matched = false;
                while tokio::time::Instant::now() < deadline {
                    if let Ok(r) = self.eval_json(tab_id, &check_js).await
                        && r.get("matched").and_then(Value::as_bool) == Some(true)
                    {
                        matched = true;
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                let _ = self.poll_tab_probe(tab_id).await;
                Ok(text_tool_result(json!({
                    "matched": matched,
                    "tab": self.get_tab_info(tab_id),
                })))
            }

            "browser_screenshot" => {
                bail!(
                    "当前处于「原生浏览器」引擎（{}），暂不支持底层像素截图；请使用 browser_snapshot / browser_dom_query 读取页面结构，或在浏览器工具栏切换至「Chrome 引擎」进行像素级截图。",
                    native_engine_platform_label()
                )
            }

            "browser_console" => {
                let level = args.get("level").and_then(Value::as_str);
                let since_seq = args.get("sinceSeq").and_then(Value::as_u64).unwrap_or(0);
                let limit = args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(50)
                    .clamp(1, 200) as usize;
                let entries: Vec<Value> = self
                    .console_entries(tab_id, level, since_seq, limit)
                    .into_iter()
                    .map(|mut e| {
                        e.text = redact_secret_text(&e.text);
                        serde_json::to_value(e).unwrap_or(Value::Null)
                    })
                    .collect();
                Ok(text_tool_result(json!({
                    "tabId": tab_id,
                    "count": entries.len(),
                    "entries": entries,
                })))
            }

            "browser_network" => {
                let mode = args.get("mode").and_then(Value::as_str).unwrap_or("list");
                if mode == "detail" {
                    let req_id = args
                        .get("requestId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .context("browser_network(mode='detail') requires 'requestId'.")?;
                    let max_bytes = args
                        .get("maxBodyBytes")
                        .and_then(Value::as_u64)
                        .unwrap_or(DEFAULT_NETWORK_DETAIL_BYTES as u64)
                        .clamp(1024, 65_536) as usize;
                    let mut body_res = self
                        .get_network_response_body(tab_id, req_id, max_bytes)
                        .await?;
                    body_res.body = redact_secret_text(&body_res.body);
                    let meta = self
                        .network_entries(tab_id, None, None, NETWORK_BUFFER_CAP)
                        .into_iter()
                        .find(|n| n.request_id == req_id);
                    return Ok(text_tool_result(json!({
                        "meta": meta,
                        "responseBody": body_res,
                    })));
                }
                let url_filter = args.get("urlFilter").and_then(Value::as_str);
                let status_filter = args
                    .get("statusFilter")
                    .and_then(Value::as_u64)
                    .map(|s| s.min(u16::MAX as u64) as u16);
                let limit = args
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(50)
                    .clamp(1, 200) as usize;
                let entries: Vec<Value> = self
                    .network_entries(tab_id, url_filter, status_filter, limit)
                    .into_iter()
                    .map(|e| {
                        json!({
                            "seq": e.seq,
                            "requestId": e.request_id,
                            "method": e.method,
                            "url": e.url,
                            "resourceType": e.resource_type,
                            "status": e.status,
                            "mimeType": e.mime_type,
                            "durationMs": e.duration_ms,
                            "encodedDataLength": e.encoded_data_length,
                            "failedError": e.failed_error,
                        })
                    })
                    .collect();
                Ok(text_tool_result(json!({
                    "tabId": tab_id,
                    "count": entries.len(),
                    "entries": entries,
                })))
            }

            "browser_tabs" => {
                let action = args
                    .get("action")
                    .and_then(Value::as_str)
                    .context("browser_tabs requires 'action' (new|select|close).")?;
                match action {
                    "new" => {
                        let url = args
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or("about:blank");
                        let tab = self.create_tab_strict(Some(url)).await?;
                        Ok(text_tool_result(json!({ "tab": tab })))
                    }
                    "select" => {
                        let target = args
                            .get("tabId")
                            .and_then(Value::as_str)
                            .unwrap_or(tab_id);
                        let tab = self.activate_tab(target).await?;
                        Ok(text_tool_result(json!({ "tab": tab })))
                    }
                    "close" => {
                        let target = args
                            .get("tabId")
                            .and_then(Value::as_str)
                            .unwrap_or(tab_id);
                        self.close_tab(target).await?;
                        Ok(text_tool_result(json!({
                            "closed": target,
                            "activeTabId": self.active_tab_id(),
                        })))
                    }
                    other => bail!("Unsupported browser_tabs action '{other}'."),
                }
            }

            "browser_navigate" => {
                let action = args.get("action").and_then(Value::as_str).unwrap_or("goto");
                let url = args.get("url").and_then(Value::as_str);
                let info = self.navigate_tab_strict(tab_id, action, url).await?;
                Ok(text_tool_result(json!({ "tab": info })))
            }

            "browser_click" => {
                let args_q = serde_json::to_string(args)?;
                let script = format!(
                    "window.__agNativeProbe ? window.__agNativeProbe.click({args_q}) : JSON.stringify({{ok:false,error:'页面调试探针尚未就绪'}})"
                );
                let res = self.eval_json(tab_id, &script).await?;
                if res.get("ok").and_then(Value::as_bool) != Some(true) {
                    bail!(
                        "{}",
                        res.get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("点击元素失败")
                    );
                }
                let x = res.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                let y = res.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                Ok(text_tool_result(json!({ "clicked": { "x": x, "y": y } })))
            }

            "browser_type" => {
                let args_q = serde_json::to_string(args)?;
                let script = format!(
                    "window.__agNativeProbe ? window.__agNativeProbe.type({args_q}) : JSON.stringify({{ok:false,error:'页面调试探针尚未就绪'}})"
                );
                let res = self.eval_json(tab_id, &script).await?;
                if res.get("ok").and_then(Value::as_bool) != Some(true) {
                    bail!(
                        "{}",
                        res.get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("输入文本失败")
                    );
                }
                Ok(text_tool_result(json!({ "ok": true })))
            }

            "browser_scroll" => {
                let amount = args.get("amount").and_then(Value::as_f64).unwrap_or(480.0);
                let dir = args
                    .get("direction")
                    .and_then(Value::as_str)
                    .unwrap_or("down");
                let (dx, dy) = match (
                    args.get("deltaX").and_then(Value::as_f64),
                    args.get("deltaY").and_then(Value::as_f64),
                ) {
                    (Some(x), Some(y)) => (x, y),
                    (x_opt, y_opt) => match dir {
                        "up" => (x_opt.unwrap_or(0.0), y_opt.unwrap_or(-amount)),
                        "left" => (x_opt.unwrap_or(-amount), y_opt.unwrap_or(0.0)),
                        "right" => (x_opt.unwrap_or(amount), y_opt.unwrap_or(0.0)),
                        _ => (x_opt.unwrap_or(0.0), y_opt.unwrap_or(amount)),
                    },
                };
                let payload = json!({
                    "selector": args.get("selector").and_then(Value::as_str),
                    "deltaX": dx,
                    "deltaY": dy,
                });
                let payload_q = serde_json::to_string(&payload)?;
                let script = format!(
                    "window.__agNativeProbe ? window.__agNativeProbe.scroll({payload_q}) : JSON.stringify({{ok:false,error:'页面调试探针尚未就绪'}})"
                );
                let res = self.eval_json(tab_id, &script).await?;
                if res.get("ok").and_then(Value::as_bool) != Some(true) {
                    bail!(
                        "{}",
                        res.get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("滚动失败")
                    );
                }
                Ok(text_tool_result(json!({
                    "scrolled": { "deltaX": dx, "deltaY": dy }
                })))
            }

            "browser_eval" => {
                let expression = args
                    .get("expression")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .context("browser_eval requires non-empty 'expression'.")?;
                let await_promise = args
                    .get("awaitPromise")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let token = format!("ev-{}", Uuid::new_v4().simple());
                let tok_q = serde_json::to_string(&token)?;
                let expr_q = serde_json::to_string(expression)?;
                let start_js = format!(
                    "window.__agNativeProbe ? window.__agNativeProbe.evalStart({tok_q}, {expr_q}, {await_promise}) : JSON.stringify({{done:true,ok:false,error:'页面调试探针尚未就绪'}})"
                );
                let mut res = self.eval_json(tab_id, &start_js).await?;
                if res.get("done").and_then(Value::as_bool) != Some(true) {
                    let poll_js = format!(
                        "window.__agNativeProbe ? window.__agNativeProbe.evalPoll({tok_q}) : JSON.stringify({{done:true,ok:false,error:'页面已刷新'}})"
                    );
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
                    loop {
                        if tokio::time::Instant::now() >= deadline {
                            bail!("JavaScript Promise evaluation timed out (12s).");
                        }
                        tokio::time::sleep(Duration::from_millis(35)).await;
                        res = self.eval_json(tab_id, &poll_js).await?;
                        if res.get("done").and_then(Value::as_bool) == Some(true) {
                            break;
                        }
                    }
                }
                if res.get("ok").and_then(Value::as_bool) != Some(true) {
                    let err_msg = res
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Unknown JavaScript error");
                    bail!("JavaScript exception: {}", redact_secret_text(err_msg));
                }
                let val = res.get("value").cloned().unwrap_or(Value::Null);
                let raw = serde_json::to_string_pretty(&val)?;
                let safe = truncate_utf8(&redact_secret_text(&raw), MAX_EVAL_RESULT_BYTES);
                Ok(json!({ "content": [{ "type": "text", "text": safe }] }))
            }

            other => bail!("Unsupported browser MCP tool '{other}'."),
        }
    }

    pub fn profile_dir(&self) -> &Path {
        &self.profile_dir
    }
}

fn text_tool_result(val: Value) -> Value {
    let text = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
    json!({
        "content": [{ "type": "text", "text": text }]
    })
}

fn should_clear_all_native_webview_data(mode: ProfileClearMode) -> bool {
    mode == ProfileClearMode::All
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        total = total.saturating_add(dir_size_bytes(&entry.path()));
    }
    total
}

fn extract_string_map(val: Option<&Value>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(obj) = val.and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                map.insert(k.clone(), s.to_owned());
            }
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::security::BlockedLocalPorts;

    #[test]
    fn navigation_guard_blocks_tauri_internal_origins_and_l3_targets() {
        let ports = BlockedLocalPorts::new();
        ports.block_port(51999);
        let guard = BrowserSecurityGuard::new(ports);

        // User-facing native webview navigation allows normal web + in-page JS/iframe schemes + LAN.
        let allowed_in_webview = [
            "about:blank",
            "about:srcdoc",
            "javascript:void(0)",
            "blob:https://example.com/1234",
            "data:text/html,<div>ok</div>",
            "https://example.com/docs",
            "http://localhost:3000/dashboard",
            "http://127.0.0.1:5173/",
            "http://192.168.1.10:8080/",
            "http://10.0.0.5/",
        ];
        for raw in allowed_in_webview {
            let u = Url::parse(raw).unwrap();
            assert!(
                validate_native_webview_navigation(&guard, &u).is_ok(),
                "expected allowed native webview URL {raw}"
            );
        }

        // Strict host & L3 hard blocks must NEVER pass even for user clicks.
        let always_blocked = [
            "tauri://localhost/index.html",
            "agplugin://demo/index.js",
            "agpreview://item/1",
            "ipc://localhost/cmd",
            "http://tauri.localhost/",
            "https://agplugin.localhost/plugin.js",
            "http://agpreview.localhost/a.html",
            "file:///etc/passwd",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.100.100.200/latest/meta-data/",
            "http://127.0.0.1:47600/",
            "http://127.0.0.1:51999/",
        ];
        for raw in always_blocked {
            let u = Url::parse(raw).unwrap();
            assert!(
                validate_native_webview_navigation(&guard, &u).is_err(),
                "expected blocked URL {raw}"
            );
        }

        // Top-level address-bar / new-window URL still blocks javascript:/data:/file:/internal/control ports.
        assert!(validate_native_user_top_level_url(&guard, "javascript:alert(1)").is_err());
        assert!(validate_native_user_top_level_url(&guard, "data:text/html,<h1>x</h1>").is_err());
        assert!(validate_native_user_top_level_url(&guard, "file:///etc/passwd").is_err());
        assert!(validate_native_user_top_level_url(&guard, "http://127.0.0.1:47600/").is_err());
        assert!(validate_native_user_top_level_url(&guard, "http://192.168.1.10:8080/").is_ok());
    }

    #[tokio::test]
    async fn ai_top_level_navigation_still_enforces_strict_private_network_blocking() {
        let guard = BrowserSecurityGuard::default();
        assert!(
            validate_native_ai_top_level_url(&guard, "http://10.0.0.5/")
                .await
                .is_err()
        );
        assert!(
            validate_native_ai_top_level_url(&guard, "http://100.64.0.1/")
                .await
                .is_err()
        );
        assert!(
            validate_native_ai_top_level_url(&guard, "javascript:alert(1)")
                .await
                .is_err()
        );
        assert!(
            validate_native_ai_top_level_url(&guard, "http://localhost:3000/")
                .await
                .is_ok()
        );
    }

    #[test]
    fn parse_eval_callback_unwraps_double_encoded_and_direct_json() {
        // Standard WKWebView / WebView2 / WebKitGTK double-encoded string from JSON.stringify(...)
        let wrapped = r#""{\"ok\":true,\"count\":3}""#;
        let parsed = parse_eval_callback_json(wrapped).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["count"], 3);

        // Direct JSON object
        let direct = r#"{"ok":true,"title":"Home"}"#;
        let parsed_direct = parse_eval_callback_json(direct).unwrap();
        assert_eq!(parsed_direct["title"], "Home");

        // Plain string (not inner JSON)
        let plain = r#""hello world""#;
        assert_eq!(parse_eval_callback_json(plain).unwrap(), json!("hello world"));

        // Empty or undefined
        assert_eq!(parse_eval_callback_json("").unwrap(), Value::Null);
        assert_eq!(parse_eval_callback_json("undefined").unwrap(), Value::Null);
    }

    #[test]
    fn engine_mode_and_bounds_helpers_behave_consistently() {
        assert_eq!(BrowserEngineMode::default(), BrowserEngineMode::Native);
        assert_eq!(
            BrowserEngineMode::from_str_lossy("chrome"),
            BrowserEngineMode::Chrome
        );
        assert_eq!(
            BrowserEngineMode::from_str_lossy("CDP"),
            BrowserEngineMode::Chrome
        );
        assert_eq!(
            BrowserEngineMode::from_str_lossy("native"),
            BrowserEngineMode::Native
        );
        assert_eq!(
            BrowserEngineMode::from_str_lossy("unknown"),
            BrowserEngineMode::Native
        );

        assert!(is_native_tab_id("nat-12345"));
        assert!(!is_native_tab_id("tab-12345"));

        assert!(NativeBounds {
            x: 10.0,
            y: 20.0,
            width: 320.0,
            height: 240.0
        }
        .is_renderable());
        assert!(!NativeBounds {
            x: 10.0,
            y: 20.0,
            width: 12.0,
            height: 240.0
        }
        .is_renderable());
        assert!(!NativeBounds {
            x: f64::NAN,
            y: 0.0,
            width: 500.0,
            height: 400.0
        }
        .is_renderable());
    }

    #[test]
    fn native_probe_script_never_exposes_tauri_ipc() {
        assert!(!NATIVE_PROBE_INIT_SCRIPT.contains("__TAURI__"));
        assert!(!NATIVE_PROBE_INIT_SCRIPT.contains("__TAURI_INTERNALS__"));
        assert!(!NATIVE_PROBE_INIT_SCRIPT.contains("ipc.localhost"));
    }

    #[test]
    fn native_user_agent_matches_desktop_safari_on_webkit_platforms() {
        let ua = native_webview_user_agent();
        if cfg!(target_os = "macos") || cfg!(target_os = "linux") {
            let text = ua.expect("WebKit platforms should set an explicit desktop Safari UA");
            assert!(text.contains("Version/"));
            assert!(text.contains("Safari/605.1.15"));
        } else {
            assert!(ua.is_none());
        }
    }

    fn make_test_native_manager() -> Arc<NativeWebviewManager> {
        let dir = std::env::temp_dir().join(format!("anticode-nat-test-{}", Uuid::new_v4()));
        NativeWebviewManager::new(dir, BrowserSecurityGuard::default(), BrowserControlLock::new())
    }

    pub(super) fn insert_test_native_tab(
        mgr: &NativeWebviewManager,
        tab_id: &str,
        session_key: &str,
        last_used_ms: u64,
    ) {
        let sk = normalize_session_key(Some(session_key));
        let mut tabs = mgr.tabs.write().unwrap_or_else(|e| e.into_inner());
        let cur = mgr
            .active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let mut sess_map = mgr
            .session_active_tabs
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = mgr.active_tab_id.write().unwrap_or_else(|e| e.into_inner());
        tabs.push(NativeTabRecord {
            tab_id: tab_id.to_owned(),
            label: format!("{NATIVE_WEBVIEW_LABEL_PREFIX}{tab_id}"),
            session_key: sk.clone(),
            last_used_ms,
            url: format!("https://example.com/{tab_id}"),
            title: tab_id.to_owned(),
            loading: false,
            can_go_back: false,
            can_go_forward: false,
            viewport_width: 1024,
            viewport_height: 768,
            console: VecDeque::new(),
            network: VecDeque::new(),
            network_bodies: HashMap::new(),
            last_probe_console_seq: 0,
            last_probe_net_seq: 0,
            last_human_ms: 0,
            picker_active: false,
        });
        sess_map.insert(sk.clone(), tab_id.to_owned());
        if *cur == sk {
            *active = Some(tab_id.to_owned());
        }
    }

    #[tokio::test]
    async fn native_session_switch_hides_empty_session_and_restores_previous() {
        let mgr = make_test_native_manager();
        mgr.sync_bounds(
            NativeBounds {
                x: 0.0,
                y: 0.0,
                width: 900.0,
                height: 600.0,
            },
            true,
        );

        mgr.set_active_session("sess-a");
        insert_test_native_tab(&mgr, "nat-a1", "sess-a", 100);
        insert_test_native_tab(&mgr, "nat-a2", "sess-a", 200);
        assert_eq!(mgr.compute_visible_tab_id().as_deref(), Some("nat-a2"));

        // Switch to a brand new empty session -> active_tab_id becomes None & all native WebViews hide
        let (b_tabs, b_active) = mgr.set_active_session("sess-b");
        assert!(b_tabs.is_empty());
        assert_eq!(b_active, None);
        assert_eq!(mgr.active_tab_id(), None);
        assert_eq!(mgr.compute_visible_tab_id(), None);

        // Switching back to sess-a restores nat-a2 without destroying tabs
        let (a_tabs, a_active) = mgr.set_active_session("sess-a");
        assert_eq!(a_tabs.len(), 2);
        assert_eq!(a_active.as_deref(), Some("nat-a2"));
        assert_eq!(mgr.compute_visible_tab_id().as_deref(), Some("nat-a2"));

        // Activate nat-a1, switch away, switch back -> remembers nat-a1
        mgr.activate_tab("nat-a1").await.unwrap();
        mgr.set_active_session("sess-b");
        assert_eq!(mgr.compute_visible_tab_id(), None);
        let (_, restored) = mgr.set_active_session("sess-a");
        assert_eq!(restored.as_deref(), Some("nat-a1"));
        assert_eq!(mgr.compute_visible_tab_id().as_deref(), Some("nat-a1"));
    }

    #[test]
    fn native_session_migration_transfers_tabs_and_preserves_parent_inheritance() {
        let mgr = make_test_native_manager();
        mgr.set_active_session("temp:new-1");
        insert_test_native_tab(&mgr, "nat-draft1", "temp:new-1", 10);
        insert_test_native_tab(&mgr, "nat-draft2", "temp:new-1", 20);

        let (tabs, active) = mgr.migrate_session("temp:new-1", "local::/app::cascade-42");
        assert_eq!(tabs.len(), 2);
        assert!(tabs
            .iter()
            .all(|t| t.session_key.as_deref() == Some("local::/app::cascade-42")));
        assert_eq!(active.as_deref(), Some("nat-draft2"));
        assert_eq!(mgr.active_session_key(), "local::/app::cascade-42");
        assert!(mgr.list_tabs_for_session(Some("temp:new-1")).is_empty());

        // Dynamic parent lookup (used by on_new_window target="_blank") sees the migrated session
        assert_eq!(
            mgr.tab_session_key("nat-draft1").as_deref(),
            Some("local::/app::cascade-42")
        );
    }

    #[tokio::test]
    async fn native_close_tab_never_leaks_into_another_session() {
        let mgr = make_test_native_manager();
        mgr.sync_bounds(
            NativeBounds {
                x: 0.0,
                y: 0.0,
                width: 900.0,
                height: 600.0,
            },
            true,
        );

        mgr.set_active_session("sess-a");
        insert_test_native_tab(&mgr, "nat-a1", "sess-a", 10);

        mgr.set_active_session("sess-b");
        insert_test_native_tab(&mgr, "nat-b1", "sess-b", 20);
        insert_test_native_tab(&mgr, "nat-b2", "sess-b", 30);

        // Close nat-b2 -> switches to nat-b1 within sess-b
        mgr.close_tab("nat-b2").await.unwrap();
        assert_eq!(mgr.active_tab_id().as_deref(), Some("nat-b1"));

        // Close last tab nat-b1 in sess-b -> MUST become None and hide all WebViews, NEVER jump to nat-a1
        mgr.close_tab("nat-b1").await.unwrap();
        assert_eq!(mgr.active_tab_id(), None);
        assert_eq!(mgr.compute_visible_tab_id(), None);
        assert!(mgr.list_tabs().is_empty());
        // sess-a tab remains intact
        assert_eq!(mgr.list_tabs_for_session(Some("sess-a")).len(), 1);
    }

    #[tokio::test]
    async fn native_cross_session_lru_eviction_and_current_session_cap() {
        let mgr = make_test_native_manager();
        mgr.set_active_session("sess-old");
        insert_test_native_tab(&mgr, "nat-old-1", "sess-old", 100);
        insert_test_native_tab(&mgr, "nat-old-2", "sess-old", 50); // oldest across sessions

        mgr.set_active_session("sess-cur");
        for i in 0..6 {
            insert_test_native_tab(&mgr, &format!("nat-cur-{i}"), "sess-cur", 200 + i as u64);
        }
        assert_eq!(mgr.list_all_tabs().len(), MAX_BROWSER_TABS);

        // At cap with cross-session tabs present -> evicts oldest non-current tab (nat-old-2)
        {
            let guard = mgr.tabs.read().unwrap_or_else(|e| e.into_inner());
            assert_eq!(
                decide_native_tab_quota(&guard, "sess-cur"),
                NativeQuotaDecision::EvictCrossSession {
                    tab_id: "nat-old-2".to_owned(),
                    session_key: "sess-old".to_owned(),
                }
            );
        }

        // After activating nat-old-2 its last_used_ms updates, so nat-old-1 becomes oldest
        mgr.activate_tab("nat-old-2").await.unwrap();
        {
            let guard = mgr.tabs.read().unwrap_or_else(|e| e.into_inner());
            assert_eq!(
                decide_native_tab_quota(&guard, "sess-cur"),
                NativeQuotaDecision::EvictCrossSession {
                    tab_id: "nat-old-1".to_owned(),
                    session_key: "sess-old".to_owned(),
                }
            );
        }

        // Close both old tabs and fill sess-cur itself to MAX_BROWSER_TABS -> CurrentSessionFull
        mgr.close_tab("nat-old-1").await.unwrap();
        mgr.close_tab("nat-old-2").await.unwrap();
        insert_test_native_tab(&mgr, "nat-cur-6", "sess-cur", 300);
        insert_test_native_tab(&mgr, "nat-cur-7", "sess-cur", 301);
        {
            let guard = mgr.tabs.read().unwrap_or_else(|e| e.into_inner());
            assert_eq!(
                decide_native_tab_quota(&guard, "sess-cur"),
                NativeQuotaDecision::CurrentSessionFull
            );
        }
    }

    #[tokio::test]
    async fn native_resolve_or_create_tab_stays_scoped_to_active_session() {
        let mgr = make_test_native_manager();
        mgr.set_active_session("sess-a");
        insert_test_native_tab(&mgr, "nat-a1", "sess-a", 10);

        mgr.set_active_session("sess-b");
        insert_test_native_tab(&mgr, "nat-b1", "sess-b", 20);

        // Default resolution picks sess-b tab, not sess-a
        assert_eq!(mgr.resolve_or_create_tab(None).await.unwrap(), "nat-b1");

        // Switch to empty sess-c: must NOT return nat-a1 or nat-b1; attempts creation in sess-c
        // (fails here only because no Tauri AppHandle is attached in unit tests)
        mgr.set_active_session("sess-c");
        let err = mgr.resolve_or_create_tab(None).await.unwrap_err();
        assert!(err.to_string().contains("尚未初始化"));
    }

    #[test]
    fn native_probe_strips_percent_c_css_formatting_specifiers() {
        assert!(NATIVE_PROBE_INIT_SCRIPT.contains("function formatConsoleArgs"));
        assert!(NATIVE_PROBE_INIT_SCRIPT.contains("spec === 'c'"));

        // If Node.js is available in the build environment, execute the real probe script in a
        // minimal DOM stub to verify `%c` stripping end-to-end.
        let harness = format!(
            r#"
const listeners = {{}};
globalThis.window = globalThis;
globalThis.location = {{ href: 'https://example.com/' }};
globalThis.document = {{ title: 'Test', readyState: 'complete' }};
globalThis.history = {{ length: 1 }};
globalThis.innerWidth = 800;
globalThis.innerHeight = 600;
globalThis.addEventListener = function(k, fn) {{ listeners[k] = fn; }};
globalThis.console = {{
  log() {{}}, info() {{}}, warn() {{}}, error() {{}}, debug() {{}}
}};
{NATIVE_PROBE_INIT_SCRIPT}
console.log('%c百度2027校园招聘', 'color:red;font-size:14px');
console.log('%c[App]%c ready=%d', 'color:green', 'color:gray', 7, 'extra');
console.log('%c   ', 'background:url(x);padding:20px');
console.log('100%%c literal', 'keep');
console.log('plain', 123);
const drained = JSON.parse(window.__agNativeProbe.drain(0, 0));
process.stdout.write(JSON.stringify(drained.console.map(c => c.text)));
"#
        );
        if let Ok(out) = std::process::Command::new("node")
            .arg("-e")
            .arg(&harness)
            .output()
            && out.status.success()
        {
            let texts: Vec<String> = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(
                texts,
                vec![
                    "百度2027校园招聘",
                    "[App] ready=7 extra",
                    "100%c literal keep",
                    "plain 123",
                ]
            );
        }
    }

    #[tokio::test]
    async fn native_clear_browsing_data_resets_profile_dir_only_when_zero_tabs_and_all_mode() {
        assert!(!should_clear_all_native_webview_data(
            ProfileClearMode::Cache
        ));
        assert!(should_clear_all_native_webview_data(ProfileClearMode::All));

        let mgr = make_test_native_manager();
        let profile = mgr.profile_dir().to_path_buf();
        std::fs::create_dir_all(profile.join("Default").join("Cache")).unwrap();
        std::fs::create_dir_all(profile.join("WebKitCache")).unwrap();
        let cookies = profile.join("Default").join("Cookies");
        let cache_blob = profile.join("Default").join("Cache").join("entry.bin");
        let webkit_blob = profile.join("WebKitCache").join("tile.bin");
        std::fs::write(&cookies, vec![7u8; 2048]).unwrap();
        std::fs::write(&cache_blob, vec![3u8; 4096]).unwrap();
        std::fs::write(&webkit_blob, vec![5u8; 1024]).unwrap();

        // Cache mode must preserve login state (Cookies) and ONLY prune pure cache subdirs.
        let cache_res = mgr
            .clear_browsing_data(ProfileClearMode::Cache)
            .await
            .unwrap();
        assert_eq!(cache_res.mode, ProfileClearMode::Cache);
        assert!(cookies.is_file());
        assert!(!cache_blob.exists());
        assert!(!webkit_blob.exists());
        assert!(cache_res.cleared_bytes >= 5120);
        assert!(cache_res.remaining_bytes >= 2048);

        // All mode with an active open tab must NOT delete the on-disk profile directory.
        insert_test_native_tab(&mgr, "nat-live", "default", 10);
        let active_res = mgr
            .clear_browsing_data(ProfileClearMode::All)
            .await
            .unwrap();
        assert_eq!(active_res.mode, ProfileClearMode::All);
        assert!(cookies.is_file());

        // Close the tab so 0 active tabs remain -> All mode wipes and recreates empty profile_dir.
        mgr.close_tab("nat-live").await.unwrap();
        let wiped_res = mgr
            .clear_browsing_data(ProfileClearMode::All)
            .await
            .unwrap();
        assert_eq!(wiped_res.mode, ProfileClearMode::All);
        assert!(wiped_res.cleared_bytes >= 2048);
        assert_eq!(wiped_res.remaining_bytes, 0);
        assert!(profile.is_dir());
        assert!(!cookies.exists());

        let _ = std::fs::remove_dir_all(&profile);
    }

    #[test]
    fn native_probe_respects_is_trusted_and_picker_bridge_events() {
        // 1. Verify probe JS ignores untrusted events and skips human marking while picker is active
        let harness = format!(
            r#"
const listeners = new Map();
globalThis.window = globalThis;
globalThis.location = {{ href: 'http://localhost:5173/' }};
globalThis.document = {{ title: 'Demo', readyState: 'complete' }};
globalThis.history = {{ length: 1 }};
globalThis.innerWidth = 800;
globalThis.innerHeight = 600;
globalThis.addEventListener = function(k, fn) {{
  if (!listeners.has(k)) listeners.set(k, []);
  listeners.get(k).push(fn);
}};
globalThis.console = {{
  log() {{}}, info() {{}}, warn() {{}}, error() {{}}, debug() {{}}
}};
{NATIVE_PROBE_INIT_SCRIPT}

// Synthetic (untrusted) pointerdown & keydown must NOT mark human interaction
for (const fn of listeners.get('pointerdown')) fn({{ isTrusted: false }});
for (const fn of listeners.get('keydown')) fn({{ isTrusted: false }});
const afterUntrusted = JSON.parse(window.__agNativeProbe.drain(0, 0)).humanInteractionMs;

// Trusted pointerdown while picker is active must NOT mark human interaction
window.__agElementPicker = {{ isActive: () => true, drain: () => [] }};
for (const fn of listeners.get('pointerdown')) fn({{ isTrusted: true }});
const afterPickerClick = JSON.parse(window.__agNativeProbe.drain(0, 0)).humanInteractionMs;

// Trusted keydown when picker is inactive MUST mark human interaction
window.__agElementPicker = {{ isActive: () => false, drain: () => [] }};
for (const fn of listeners.get('keydown')) fn({{ isTrusted: true }});
const afterTrusted = JSON.parse(window.__agNativeProbe.drain(0, 0)).humanInteractionMs;

process.stdout.write(JSON.stringify({{ afterUntrusted, afterPickerClick, afterTrusted }}));
"#
        );
        if let Ok(out) = std::process::Command::new("node")
            .arg("-e")
            .arg(&harness)
            .output()
            && out.status.success()
        {
            let v: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(v["afterUntrusted"], 0);
            assert_eq!(v["afterPickerClick"], 0);
            assert!(v["afterTrusted"].as_u64().unwrap() > 0);
        }

        // 2. Verify apply_probe_payload forwards ElementPicked / PickerStateChanged and preempts AI lease on humanInteractionMs
        let mgr = make_test_native_manager();
        insert_test_native_tab(&mgr, "nat-p1", "sess-a", 10);
        let mut rx = mgr.subscribe_devtools();

        let guard = mgr
            .control_lock
            .begin_ai_action(
                "nat-p1",
                "c1",
                "browser_click",
                crate::approval_policy::BrowserToolRiskTier::L1Interact,
            )
            .unwrap();
        drop(guard); // now in AI lease window
        assert!(mgr.control_lock.is_ai_controlling("nat-p1"));

        mgr.apply_probe_payload(
            "nat-p1",
            &json!({
                "humanInteractionMs": 123456,
                "pickerEvents": [
                    {
                        "kind": "elementPicked",
                        "element": {
                            "selector": "#save",
                            "tagName": "button",
                            "id": "save",
                            "classes": ["btn"],
                            "text": "Save",
                            "htmlSnippet": "<button id=\"save\">Save</button>",
                            "rect": { "x": 5, "y": 6, "width": 60, "height": 28 },
                            "url": "http://localhost:5173/",
                            "title": "Demo"
                        }
                    },
                    { "kind": "pickerState", "active": false }
                ],
                "pickerActive": false
            }),
        );

        assert!(mgr.control_lock.is_human_takeover("nat-p1"));
        match rx.try_recv().unwrap() {
            DevtoolsEvent::ElementPicked { tab_id, element } => {
                assert_eq!(tab_id, "nat-p1");
                assert_eq!(element["selector"], "#save");
            }
            other => panic!("expected ElementPicked, got {other:?}"),
        }
        match rx.try_recv().unwrap() {
            DevtoolsEvent::PickerStateChanged { tab_id, active } => {
                assert_eq!(tab_id, "nat-p1");
                assert!(!active);
            }
            other => panic!("expected PickerStateChanged(false), got {other:?}"),
        }
    }
}
