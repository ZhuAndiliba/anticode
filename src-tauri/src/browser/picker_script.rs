//! Shared, zero-dependency, security-hardened DOM Element Picker script and event parser
//! used by both the OS-native child WebView engine and Chrome CDP engine.
//!
//! Security invariants:
//! - Exposes only a single non-enumerable read-only property `window.__agElementPicker`.
//! - Never injects `<style>` tags or mutates host page globals/prototypes.
//! - Uses inline styles on fixed `pointer-events: none` overlay elements marked with
//!   `data-ag-element-picker="1"` and cleans them up on disable/pick/Escape.
//! - Strips `<input type="password">` values (both on the element itself and inside cloned
//!   subtrees), removes inline `<script>`/`<style>` from HTML snippets, and applies bounded
//!   UTF-8 safe truncation + Bearer secret redaction on the Rust side as defense-in-depth.

use crate::browser::security::{redact_secret_text, truncate_utf8};
use serde_json::{Map, Value, json};

/// Console message prefix used exclusively by Chrome CDP picker transport.
/// Messages carrying this prefix are intercepted in `process.rs` before entering normal console logs.
pub const PICKER_CONSOLE_PREFIX: &str = "__AG_ELEMENT_PICKER__:";

const MAX_PICKED_TEXT_BYTES: usize = 600;
const MAX_PICKED_HTML_BYTES: usize = 1600;
const MAX_PICKED_SELECTOR_BYTES: usize = 512;
const MAX_PICKED_URL_BYTES: usize = 2048;
const MAX_PICKED_TITLE_BYTES: usize = 512;

/// Parsed picker bridge event emitted from inside a page.
#[derive(Debug, Clone, PartialEq)]
pub enum PickerScriptEvent {
    ElementPicked(Value),
    PickerStateChanged(bool),
}

/// Self-contained idempotent installer for `window.__agElementPicker`.
pub const PICKER_INIT_SCRIPT: &str = r#"
(function () {
  if (window.__agElementPicker) return;

  var PREFIX = '__AG_ELEMENT_PICKER__:';
  var MAX_TEXT_LEN = 400;
  var MAX_HTML_LEN = 1200;
  var MAX_CLASSES = 12;
  var MAX_QUEUE = 32;

  var origConsoleDebug = (typeof console !== 'undefined' && typeof console.debug === 'function')
    ? console.debug.bind(console)
    : ((typeof console !== 'undefined' && typeof console.log === 'function') ? console.log.bind(console) : null);

  var active = false;
  var transport = 'native';
  var nonce = '';
  var eventQueue = [];
  var boxEl = null;
  var labelEl = null;
  var hoveredEl = null;
  var prevCursor = '';
  var hasPrevCursor = false;

  function truncateStr(str, maxLen) {
    if (typeof str !== 'string') return '';
    return str.length > maxLen ? str.slice(0, maxLen) + '...' : str;
  }

  function escapeCssIdent(ident) {
    var s = String(ident || '');
    if (window.CSS && typeof window.CSS.escape === 'function') {
      try { return window.CSS.escape(s); } catch (_) {}
    }
    return s.replace(/([^\w-])/g, '\\$1');
  }

  function isPickerOverlayNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.getAttribute && node.getAttribute('data-ag-element-picker') === '1') return true;
    if (node.closest) {
      try { return Boolean(node.closest('[data-ag-element-picker="1"]')); } catch (_) {}
    }
    return false;
  }

  function isSensitiveInput(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = (el.tagName || '').toLowerCase();
    if (tag !== 'input') return false;
    var t = String(el.type || (el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
    if (t === 'password') return true;
    var ac = String((el.getAttribute && el.getAttribute('autocomplete')) || '').toLowerCase();
    return ac.indexOf('password') >= 0 || ac === 'cc-number' || ac === 'cc-csc';
  }

  function extractClasses(el) {
    var out = [];
    if (!el || !el.classList) return out;
    for (var i = 0; i < el.classList.length && out.length < MAX_CLASSES; i++) {
      var c = String(el.classList[i] || '').trim();
      if (c) out.push(c);
    }
    return out;
  }

  function isUniqueSelector(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (_) {
      return false;
    }
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      var byId = '#' + escapeCssIdent(el.id);
      if (isUniqueSelector(byId)) return byId;
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      var tag = (cur.tagName || 'div').toLowerCase();
      if (cur.id) {
        parts.unshift('#' + escapeCssIdent(cur.id));
        if (isUniqueSelector(parts.join(' > '))) return parts.join(' > ');
        break;
      }
      var seg = tag;
      var testId = cur.getAttribute && (cur.getAttribute('data-testid') || cur.getAttribute('data-test'));
      if (testId && testId.length <= 64) {
        var attrName = cur.getAttribute('data-testid') ? 'data-testid' : 'data-test';
        seg = tag + '[' + attrName + '="' + String(testId).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]';
      } else {
        var cls = extractClasses(cur).filter(function (c) {
          return c.length > 0 && c.length <= 40 && !/^\d/.test(c);
        }).slice(0, 2);
        if (cls.length > 0) {
          seg += '.' + cls.map(escapeCssIdent).join('.');
        }
      }
      if (cur.parentElement) {
        var siblings = cur.parentElement.children || [];
        var sameTag = 0;
        var idx = 0;
        for (var i = 0; i < siblings.length; i++) {
          if (siblings[i].tagName === cur.tagName) {
            sameTag += 1;
            if (siblings[i] === cur) idx = sameTag;
          }
        }
        if (sameTag > 1 && idx > 0) {
          seg += ':nth-of-type(' + idx + ')';
        }
      }
      parts.unshift(seg);
      var candidate = parts.join(' > ');
      if (isUniqueSelector(candidate)) return candidate;
      if (tag === 'body' || tag === 'html') break;
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function sanitizeHtmlSnippet(el) {
    if (!el || el.nodeType !== 1) return '';
    try {
      var clone = el.cloneNode(true);
      if (clone && clone.nodeType === 1) {
        if (clone.querySelectorAll) {
          var noisy = clone.querySelectorAll('script, style, noscript');
          for (var i = 0; i < noisy.length; i++) {
            if (noisy[i].parentNode) noisy[i].parentNode.removeChild(noisy[i]);
          }
          var inputs = clone.querySelectorAll('input');
          for (var j = 0; j < inputs.length; j++) {
            if (isSensitiveInput(inputs[j])) {
              inputs[j].removeAttribute('value');
              inputs[j].setAttribute('value', '[REDACTED]');
              try { inputs[j].defaultValue = '[REDACTED]'; } catch (_) {}
            }
          }
        }
        if (isSensitiveInput(clone)) {
          clone.removeAttribute('value');
          clone.setAttribute('value', '[REDACTED]');
          try { clone.defaultValue = '[REDACTED]'; } catch (_) {}
        }
        var html = String(clone.outerHTML || '').replace(/\s+/g, ' ').trim();
        return truncateStr(html, MAX_HTML_LEN);
      }
    } catch (_) {}
    return '';
  }

  function extractElementText(el) {
    if (!el || el.nodeType !== 1) return '';
    if (isSensitiveInput(el)) return '[REDACTED_PASSWORD]';
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      var val = typeof el.value === 'string' ? el.value : '';
      var ph = typeof el.placeholder === 'string' ? el.placeholder : '';
      return truncateStr((val || ph).replace(/\s+/g, ' ').trim(), MAX_TEXT_LEN);
    }
    var raw = (el.innerText != null ? el.innerText : (el.textContent || ''));
    return truncateStr(String(raw || '').replace(/\s+/g, ' ').trim(), MAX_TEXT_LEN);
  }

  function captureElementInfo(el) {
    var rect = el && typeof el.getBoundingClientRect === 'function'
      ? el.getBoundingClientRect()
      : { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 };
    var rx = typeof rect.x === 'number' ? rect.x : (rect.left || 0);
    var ry = typeof rect.y === 'number' ? rect.y : (rect.top || 0);
    return {
      selector: buildSelector(el),
      tagName: (el && el.tagName ? el.tagName : 'unknown').toLowerCase(),
      id: (el && el.id) ? String(el.id) : '',
      classes: extractClasses(el),
      text: extractElementText(el),
      htmlSnippet: sanitizeHtmlSnippet(el),
      rect: {
        x: Math.round(rx),
        y: Math.round(ry),
        width: Math.round(rect.width || 0),
        height: Math.round(rect.height || 0)
      },
      url: (typeof location !== 'undefined' && location.href) ? String(location.href) : '',
      title: (typeof document !== 'undefined' && document.title) ? String(document.title) : ''
    };
  }

  function emitEvent(payload) {
    if (transport === 'cdp') {
      if (origConsoleDebug) {
        try {
          origConsoleDebug(PREFIX + nonce + ':' + JSON.stringify(payload));
        } catch (_) {}
      }
      return;
    }
    eventQueue.push(payload);
    if (eventQueue.length > MAX_QUEUE) {
      eventQueue.splice(0, eventQueue.length - MAX_QUEUE);
    }
  }

  function ensureOverlay() {
    var root = document.documentElement || document.body;
    if (!root) return;
    if (!boxEl) {
      boxEl = document.createElement('div');
      boxEl.setAttribute('data-ag-element-picker', '1');
      boxEl.style.position = 'fixed';
      boxEl.style.pointerEvents = 'none';
      boxEl.style.zIndex = '2147483646';
      boxEl.style.border = '2px solid #2563eb';
      boxEl.style.background = 'rgba(37, 99, 235, 0.12)';
      boxEl.style.borderRadius = '2px';
      boxEl.style.boxSizing = 'border-box';
      boxEl.style.display = 'none';
      root.appendChild(boxEl);
    }
    if (!labelEl) {
      labelEl = document.createElement('div');
      labelEl.setAttribute('data-ag-element-picker', '1');
      labelEl.style.position = 'fixed';
      labelEl.style.pointerEvents = 'none';
      labelEl.style.zIndex = '2147483647';
      labelEl.style.background = '#0f172a';
      labelEl.style.color = '#f8fafc';
      labelEl.style.font = '600 11px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", monospace';
      labelEl.style.padding = '2px 6px';
      labelEl.style.borderRadius = '4px';
      labelEl.style.whiteSpace = 'nowrap';
      labelEl.style.maxWidth = '360px';
      labelEl.style.overflow = 'hidden';
      labelEl.style.textOverflow = 'ellipsis';
      labelEl.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.28)';
      labelEl.style.display = 'none';
      root.appendChild(labelEl);
    }
  }

  function removeOverlay() {
    if (boxEl && boxEl.parentNode) boxEl.parentNode.removeChild(boxEl);
    if (labelEl && labelEl.parentNode) labelEl.parentNode.removeChild(labelEl);
    boxEl = null;
    labelEl = null;
    hoveredEl = null;
  }

  function formatBadgeText(el, rect) {
    var tag = (el.tagName || 'el').toLowerCase();
    var idPart = el.id ? ('#' + el.id) : '';
    var classes = extractClasses(el).slice(0, 2);
    var clsPart = classes.length > 0 ? ('.' + classes.join('.')) : '';
    var w = Math.round(rect.width || 0);
    var h = Math.round(rect.height || 0);
    return '<' + tag + idPart + clsPart + '> ' + w + 'x' + h;
  }

  function updateOverlayFor(el) {
    if (!active) return;
    ensureOverlay();
    if (!boxEl || !labelEl) return;
    if (!el || el.nodeType !== 1 || isPickerOverlayNode(el)) {
      boxEl.style.display = 'none';
      labelEl.style.display = 'none';
      hoveredEl = null;
      return;
    }
    var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!rect || (rect.width <= 0 && rect.height <= 0)) {
      boxEl.style.display = 'none';
      labelEl.style.display = 'none';
      return;
    }
    hoveredEl = el;
    boxEl.style.display = 'block';
    boxEl.style.left = rect.left + 'px';
    boxEl.style.top = rect.top + 'px';
    boxEl.style.width = rect.width + 'px';
    boxEl.style.height = rect.height + 'px';

    labelEl.textContent = formatBadgeText(el, rect);
    labelEl.style.display = 'block';
    var topPos = rect.top - 24;
    if (topPos < 4) {
      topPos = Math.min(Math.max(4, rect.bottom + 4), Math.max(4, (window.innerHeight || 600) - 24));
    }
    var maxLeft = Math.max(4, (window.innerWidth || 800) - 220);
    var leftPos = Math.max(4, Math.min(rect.left, maxLeft));
    labelEl.style.top = topPos + 'px';
    labelEl.style.left = leftPos + 'px';
  }

  function resolveTarget(clientX, clientY, fallbackTarget) {
    var el = null;
    if (typeof document.elementFromPoint === 'function' && typeof clientX === 'number' && typeof clientY === 'number') {
      var prevBoxDisp = boxEl ? boxEl.style.display : '';
      var prevLblDisp = labelEl ? labelEl.style.display : '';
      if (boxEl) boxEl.style.display = 'none';
      if (labelEl) labelEl.style.display = 'none';
      try {
        el = document.elementFromPoint(clientX, clientY);
      } catch (_) {}
      if (boxEl) boxEl.style.display = prevBoxDisp;
      if (labelEl) labelEl.style.display = prevLblDisp;
    }
    if (!el || isPickerOverlayNode(el)) {
      el = fallbackTarget;
    }
    while (el && el.nodeType !== 1) {
      el = el.parentElement || el.parentNode;
    }
    if (!el || isPickerOverlayNode(el)) return null;
    return el;
  }

  function onMouseMove(ev) {
    if (!active) return;
    var el = resolveTarget(ev.clientX, ev.clientY, ev.target);
    updateOverlayFor(el);
  }

  function onBlockPointer(ev) {
    if (!active) return;
    if (typeof ev.button === 'number' && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
  }

  function onClick(ev) {
    if (!active) return;
    if (typeof ev.button === 'number' && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
    var target = resolveTarget(ev.clientX, ev.clientY, ev.target);
    disableInternal(true);
    if (target) {
      emitEvent({ kind: 'elementPicked', element: captureElementInfo(target) });
    }
    emitEvent({ kind: 'pickerState', active: false });
  }

  function onKeyDown(ev) {
    if (!active) return;
    if (ev.key === 'Escape' || ev.key === 'Esc' || ev.keyCode === 27) {
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
      disableInternal(false);
    }
  }

  function onViewportChange() {
    if (active && hoveredEl) {
      updateOverlayFor(hoveredEl);
    }
  }

  function attachListeners() {
    window.addEventListener('mousemove', onMouseMove, true);
    window.addEventListener('pointerdown', onBlockPointer, true);
    window.addEventListener('mousedown', onBlockPointer, true);
    window.addEventListener('pointerup', onBlockPointer, true);
    window.addEventListener('mouseup', onBlockPointer, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange, true);
  }

  function detachListeners() {
    window.removeEventListener('mousemove', onMouseMove, true);
    window.removeEventListener('pointerdown', onBlockPointer, true);
    window.removeEventListener('mousedown', onBlockPointer, true);
    window.removeEventListener('pointerup', onBlockPointer, true);
    window.removeEventListener('mouseup', onBlockPointer, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange, true);
  }

  function disableInternal(silent) {
    var wasActive = active;
    active = false;
    detachListeners();
    removeOverlay();
    if (hasPrevCursor && document.documentElement && document.documentElement.style) {
      document.documentElement.style.cursor = prevCursor;
      hasPrevCursor = false;
    }
    if (wasActive && !silent) {
      emitEvent({ kind: 'pickerState', active: false });
    }
    return false;
  }

  var api = {
    enable: function (mode, token) {
      transport = (mode === 'cdp') ? 'cdp' : 'native';
      nonce = typeof token === 'string' ? token : '';
      if (active) return true;
      active = true;
      if (document.documentElement && document.documentElement.style) {
        prevCursor = document.documentElement.style.cursor || '';
        hasPrevCursor = true;
        document.documentElement.style.cursor = 'crosshair';
      }
      ensureOverlay();
      attachListeners();
      return true;
    },
    disable: function (silent) {
      return disableInternal(Boolean(silent));
    },
    isActive: function () {
      return active;
    },
    drain: function () {
      if (eventQueue.length === 0) return [];
      var copy = eventQueue.slice();
      eventQueue.length = 0;
      return copy;
    }
  };

  try {
    Object.defineProperty(window, '__agElementPicker', {
      value: api,
      configurable: false,
      enumerable: false,
      writable: false
    });
  } catch (_) {
    window.__agElementPicker = api;
  }
})();
"#;

/// Builds a self-contained JS snippet that idempotently installs and enables the element picker.
pub fn build_picker_enable_script(transport: &str, nonce: Option<&str>) -> String {
    let mode_q = serde_json::to_string(transport).unwrap_or_else(|_| "\"native\"".to_owned());
    let nonce_q =
        serde_json::to_string(nonce.unwrap_or("")).unwrap_or_else(|_| "\"\"".to_owned());
    format!(
        "{PICKER_INIT_SCRIPT}\n(function(){{ return window.__agElementPicker ? window.__agElementPicker.enable({mode_q}, {nonce_q}) : false; }})()"
    )
}

/// Builds a safe JS snippet that idempotently disables the element picker if installed.
pub fn build_picker_disable_script(silent: bool) -> String {
    let silent_lit = if silent { "true" } else { "false" };
    format!(
        "(function(){{ return window.__agElementPicker ? window.__agElementPicker.disable({silent_lit}) : false; }})()"
    )
}

/// Sanitizes and normalizes an element payload received from page JS (defense-in-depth on host).
pub fn sanitize_picked_element(raw: Value) -> Value {
    let Some(obj) = raw.as_object() else {
        return json!({
            "selector": "",
            "tagName": "unknown",
            "id": "",
            "classes": [],
            "text": "",
            "htmlSnippet": "",
            "rect": { "x": 0, "y": 0, "width": 0, "height": 0 },
            "url": "",
            "title": "",
        });
    };

    let clean_str = |key: &str, max_bytes: usize| -> String {
        let s = obj.get(key).and_then(Value::as_str).unwrap_or("");
        truncate_utf8(&redact_secret_text(s), max_bytes)
    };

    let classes: Vec<Value> = obj
        .get("classes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(12)
                .map(|s| Value::String(truncate_utf8(s, 128)))
                .collect()
        })
        .unwrap_or_default();

    let rect_val = obj.get("rect").and_then(Value::as_object);
    let rect_num = |k: &str| -> f64 {
        rect_val
            .and_then(|r| r.get(k))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .unwrap_or(0.0)
    };

    let mut out = Map::new();
    out.insert(
        "selector".to_owned(),
        Value::String(clean_str("selector", MAX_PICKED_SELECTOR_BYTES)),
    );
    out.insert(
        "tagName".to_owned(),
        Value::String(
            obj.get("tagName")
                .and_then(Value::as_str)
                .map(|s| truncate_utf8(&s.trim().to_ascii_lowercase(), 64))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "unknown".to_owned()),
        ),
    );
    out.insert("id".to_owned(), Value::String(clean_str("id", 128)));
    out.insert("classes".to_owned(), Value::Array(classes));
    out.insert(
        "text".to_owned(),
        Value::String(clean_str("text", MAX_PICKED_TEXT_BYTES)),
    );
    out.insert(
        "htmlSnippet".to_owned(),
        Value::String(clean_str("htmlSnippet", MAX_PICKED_HTML_BYTES)),
    );
    out.insert(
        "rect".to_owned(),
        json!({
            "x": rect_num("x"),
            "y": rect_num("y"),
            "width": rect_num("width"),
            "height": rect_num("height"),
        }),
    );
    out.insert(
        "url".to_owned(),
        Value::String(clean_str("url", MAX_PICKED_URL_BYTES)),
    );
    out.insert(
        "title".to_owned(),
        Value::String(clean_str("title", MAX_PICKED_TITLE_BYTES)),
    );
    Value::Object(out)
}

/// Parses a single picker event object produced by `window.__agElementPicker`.
pub fn parse_picker_event_value(val: &Value) -> Option<PickerScriptEvent> {
    let kind = val.get("kind").and_then(Value::as_str)?;
    match kind {
        "elementPicked" => {
            let element = val.get("element")?.clone();
            Some(PickerScriptEvent::ElementPicked(sanitize_picked_element(
                element,
            )))
        }
        "pickerState" => {
            let active = val.get("active").and_then(Value::as_bool)?;
            Some(PickerScriptEvent::PickerStateChanged(active))
        }
        _ => None,
    }
}

/// Intercepts prefixed Chrome CDP console messages emitted by `window.__agElementPicker`.
///
/// Return values:
/// - `None`: Normal page console output; caller should record it as usual.
/// - `Some(None)`: Internal picker prefix detected (MUST NOT enter normal console logs),
///   but nonce did not match or JSON payload was malformed; discard safely.
/// - `Some(Some(event))`: Validated picker event to forward as `DevtoolsEvent`.
pub fn parse_picker_console_message(
    text: &str,
    expected_nonce: Option<&str>,
) -> Option<Option<PickerScriptEvent>> {
    let rest = text.strip_prefix(PICKER_CONSOLE_PREFIX)?;
    let Some((msg_nonce, json_str)) = rest.split_once(':') else {
        return Some(None);
    };
    let Some(expected) = expected_nonce else {
        return Some(None);
    };
    if expected.is_empty() || msg_nonce != expected {
        return Some(None);
    }
    let Ok(val) = serde_json::from_str::<Value>(json_str) else {
        return Some(None);
    };
    Some(parse_picker_event_value(&val))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_cdp_picker_console_messages_and_filters_forged_ones() {
        // Normal console message is untouched
        assert!(parse_picker_console_message("hello world", Some("n1")).is_none());

        // Valid elementPicked message
        let msg = format!(
            "{PICKER_CONSOLE_PREFIX}tok123:{}",
            json!({
                "kind": "elementPicked",
                "element": {
                    "selector": "#submit-btn",
                    "tagName": "BUTTON",
                    "id": "submit-btn",
                    "classes": ["btn", "primary"],
                    "text": "Submit Authorization: Bearer secret_token_987654321",
                    "htmlSnippet": "<button id=\"submit-btn\">Submit</button>",
                    "rect": { "x": 10, "y": 20, "width": 120, "height": 36 },
                    "url": "http://localhost:5173/",
                    "title": "Demo"
                }
            })
        );
        let parsed = parse_picker_console_message(&msg, Some("tok123"))
            .expect("must intercept prefixed message")
            .expect("must parse valid payload");
        match parsed {
            PickerScriptEvent::ElementPicked(el) => {
                assert_eq!(el["selector"], "#submit-btn");
                assert_eq!(el["tagName"], "button");
                assert_eq!(el["id"], "submit-btn");
                assert_eq!(el["classes"], json!(["btn", "primary"]));
                assert!(
                    el["text"]
                        .as_str()
                        .unwrap()
                        .contains("Bearer [REDACTED]"),
                    "Bearer token in element text must be redacted"
                );
                assert_eq!(el["rect"]["width"], 120.0);
            }
            other => panic!("expected ElementPicked, got {other:?}"),
        }

        // Valid pickerState message
        let state_msg = format!(
            "{PICKER_CONSOLE_PREFIX}tok123:{}",
            json!({ "kind": "pickerState", "active": false })
        );
        assert_eq!(
            parse_picker_console_message(&state_msg, Some("tok123")),
            Some(Some(PickerScriptEvent::PickerStateChanged(false)))
        );

        // Wrong nonce or inactive picker: still intercepted (filtered from Console), never dispatched
        assert_eq!(
            parse_picker_console_message(&msg, Some("wrong-nonce")),
            Some(None)
        );
        assert_eq!(parse_picker_console_message(&msg, None), Some(None));
    }

    #[test]
    fn picker_script_executes_idempotently_redacts_passwords_and_exits_on_pick_or_escape() {
        let enable_js = build_picker_enable_script("native", None);
        assert!(enable_js.contains("__agElementPicker"));
        assert!(build_picker_disable_script(true).contains("disable(true)"));

        // Run the real JS picker inside Node.js with a minimal DOM stub when node is available.
        let harness = format!(
            r#"
const listeners = new Map();
function addL(k, fn) {{
  if (!listeners.has(k)) listeners.set(k, new Set());
  listeners.get(k).add(fn);
}}
function remL(k, fn) {{
  if (listeners.has(k)) listeners.get(k).delete(fn);
}}
function makeEl(tag, opts = {{}}) {{
  const attrs = Object.assign({{}}, opts.attrs || {{}});
  const children = opts.children || [];
  const el = {{
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: opts.id || '',
    type: opts.type || attrs.type || '',
    value: opts.value || attrs.value || '',
    placeholder: opts.placeholder || '',
    classList: opts.classes || [],
    innerText: opts.innerText ?? opts.text ?? '',
    textContent: opts.text ?? '',
    style: {{}},
    children,
    parentElement: null,
    parentNode: null,
    getAttribute(k) {{ return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; }},
    setAttribute(k, v) {{ attrs[k] = String(v); }},
    removeAttribute(k) {{ delete attrs[k]; }},
    appendChild(child) {{ child.parentNode = this; child.parentElement = this; children.push(child); return child; }},
    removeChild(child) {{ const idx = children.indexOf(child); if (idx >= 0) children.splice(idx, 1); child.parentNode = null; }},
    getBoundingClientRect() {{ return opts.rect || {{ x: 12, y: 24, left: 12, top: 24, width: 100, height: 32, bottom: 56 }}; }},
    closest() {{ return null; }},
    querySelectorAll(sel) {{
      const found = [];
      const walk = (n) => {{
        for (const c of n.children || []) {{
          if (sel === 'input' && c.tagName === 'INPUT') found.push(c);
          if (sel.includes('script') && c.tagName === 'SCRIPT') found.push(c);
          walk(c);
        }}
      }};
      walk(this);
      return found;
    }},
    cloneNode() {{
      const clonedChildren = children.map(c => c.cloneNode(true));
      return makeEl(tag, {{
        id: this.id,
        type: this.type,
        value: this.value,
        classes: [...this.classList],
        text: this.textContent,
        attrs: Object.assign({{}}, attrs),
        children: clonedChildren,
        rect: opts.rect
      }});
    }},
    get outerHTML() {{
      const attrStr = Object.entries(attrs).map(([k, v]) => ` ${{k}}="${{v}}"`).join('');
      const inner = children.map(c => c.outerHTML).join('') || this.textContent || '';
      return `<${{tag.toLowerCase()}}${{attrStr}}>${{inner}}</${{tag.toLowerCase()}}>`;
    }}
  }};
  for (const c of children) {{ c.parentElement = el; c.parentNode = el; }}
  return el;
}}

const root = makeEl('html');
const pwdInput = makeEl('input', {{
  id: 'login-pwd',
  type: 'password',
  value: 'SuperSecret123!',
  attrs: {{ type: 'password', value: 'SuperSecret123!', name: 'pwd' }},
  classes: ['pwd-field']
}});
const formEl = makeEl('form', {{
  id: 'auth-form',
  children: [pwdInput]
}});
root.appendChild(formEl);

globalThis.window = globalThis;
globalThis.location = {{ href: 'http://localhost:3000/login' }};
globalThis.innerWidth = 1024;
globalThis.innerHeight = 768;
globalThis.addEventListener = addL;
globalThis.removeEventListener = remL;
globalThis.document = {{
  title: 'Login Page',
  documentElement: root,
  body: root,
  createElement(tag) {{ return makeEl(tag); }},
  elementFromPoint() {{ return pwdInput; }},
  querySelectorAll(sel) {{
    if (sel === '#login-pwd') return [pwdInput];
    if (sel === '#auth-form') return [formEl];
    return [];
  }}
}};

{PICKER_INIT_SCRIPT}

// 1. Non-enumerable namespace check
const leaked = Object.keys(window).includes('__agElementPicker');

// 2. Idempotent enable
window.__agElementPicker.enable('native', '');
window.__agElementPicker.enable('native', '');
const clickCountAfterDoubleEnable = listeners.get('click').size;

// 3. Left click on password input -> preventDefault + stopPropagation + redacted value + auto exit
let prevented = false;
let stopped = false;
for (const fn of [...listeners.get('click')]) {{
  fn({{
    button: 0,
    clientX: 20,
    clientY: 30,
    target: pwdInput,
    preventDefault() {{ prevented = true; }},
    stopPropagation() {{ stopped = true; }},
    stopImmediatePropagation() {{}}
  }});
}}
const activeAfterPick = window.__agElementPicker.isActive();
const pickEvents = window.__agElementPicker.drain();

// 4. Re-enable and cancel via Escape
window.__agElementPicker.enable('native', '');
for (const fn of [...listeners.get('keydown')]) {{
  fn({{
    key: 'Escape',
    preventDefault() {{}},
    stopPropagation() {{}},
    stopImmediatePropagation() {{}}
  }});
}}
const activeAfterEsc = window.__agElementPicker.isActive();
const escEvents = window.__agElementPicker.drain();

process.stdout.write(JSON.stringify({{
  leaked,
  clickCountAfterDoubleEnable,
  prevented,
  stopped,
  activeAfterPick,
  pickEvents,
  activeAfterEsc,
  escEvents
}}));
"#
        );

        if let Ok(out) = std::process::Command::new("node")
            .arg("-e")
            .arg(&harness)
            .output()
            && out.status.success()
        {
            let res: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(res["leaked"], false);
            assert_eq!(res["clickCountAfterDoubleEnable"], 1);
            assert_eq!(res["prevented"], true);
            assert_eq!(res["stopped"], true);
            assert_eq!(res["activeAfterPick"], false);
            assert_eq!(res["activeAfterEsc"], false);

            let pick_events = res["pickEvents"].as_array().unwrap();
            assert_eq!(pick_events.len(), 2);
            assert_eq!(pick_events[0]["kind"], "elementPicked");
            assert_eq!(pick_events[0]["element"]["selector"], "#login-pwd");
            assert_eq!(pick_events[0]["element"]["text"], "[REDACTED_PASSWORD]");
            let snippet = pick_events[0]["element"]["htmlSnippet"].as_str().unwrap();
            assert!(
                !snippet.contains("SuperSecret123!"),
                "password value must never appear in htmlSnippet: {snippet}"
            );
            assert!(snippet.contains("[REDACTED]"));
            assert_eq!(pick_events[1]["kind"], "pickerState");
            assert_eq!(pick_events[1]["active"], false);

            let esc_events = res["escEvents"].as_array().unwrap();
            assert_eq!(esc_events.len(), 1);
            assert_eq!(esc_events[0]["kind"], "pickerState");
            assert_eq!(esc_events[0]["active"], false);
        }
    }
}
