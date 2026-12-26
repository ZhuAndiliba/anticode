//! Built-in lightweight Streamable HTTP MCP Server (`2025-11-25` / `2025-03-26`)
//! exposing 13 statically risk-tiered browser debugging tools to Antigravity LS.
//!
//! Security hardening:
//! 1. Strictly binds `127.0.0.1:0` (OS-assigned ephemeral loopback port).
//! 2. Per-session 256-bit random Bearer Token checked via constant-time comparison.
//! 3. Strict `Host` check (`127.0.0.1:<port>` or `localhost:<port>`) against DNS rebinding.
//! 4. Rejects ANY non-empty `Origin` header with `403 Forbidden` (no CORS headers).
//! 5. 1 MiB request body cap, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.
//! 6. Every tool call enforces `BrowserControlLock` (Decision 1: blocks L0+L1+L2 with
//!    `ERR_HUMAN_TAKEOVER` on human takeover) and L3 `BrowserSecurityGuard`.

use crate::{
    approval_policy::{BROWSER_MCP_SERVER_NAME, classify_browser_mcp_tool},
    browser::{
        native_webview::{BrowserEngineMode, NativeWebviewManager, is_native_tab_id},
        process::{
            ChromeProcessManager, DEFAULT_BROWSER_SESSION_KEY, KeyDispatchInput,
            MouseDispatchInput, ViewportSpec,
        },
        security::{
            BrowserControlLock, BrowserSecurityGuard, ERR_HUMAN_TAKEOVER, SystemDnsResolver,
            redact_headers, redact_secret_text, truncate_utf8,
        },
    },
    remote_workspace::crypto::constant_time_eq_str,
};
use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, watch},
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

pub const MAX_MCP_BODY_BYTES: usize = 1024 * 1024; // 1 MiB
const MAX_MCP_HEADER_BYTES: usize = 32 * 1024;
const DEFAULT_PROTOCOL_VERSION: &str = "2025-11-25";
const MAX_EVAL_RESULT_BYTES: usize = 16 * 1024;
const DEFAULT_NETWORK_DETAIL_BYTES: usize = 32 * 1024;

/// High-signal routing instructions returned in MCP `initialize.result.instructions` so the AI
/// prefers AntiCode's live embedded browser over spawning a separate external Chrome window.
pub const BROWSER_MCP_SERVER_INSTRUCTIONS: &str = "\
anticode-browser is the user's live embedded browser inside the AntiCode desktop app (visible directly in the user's right-hand Browser tab, isolated per chat session).\n\
Routing policy:\n\
- Whenever opening or previewing localhost or any web page, checking Console errors, Network requests, or DOM, or interactively debugging a page, ALWAYS prefer anticode-browser tools (browser_navigate, browser_state, browser_snapshot, browser_dom_query, browser_console, browser_network, browser_click, browser_type, browser_scroll, browser_wait, browser_screenshot, browser_eval, browser_tabs).\n\
- Do NOT invoke the external `browser` subagent to launch a separate standalone Chrome window when anticode-browser can handle the task.\n\
- Only fall back to an external/system Chrome browser when the user explicitly requests a standalone external Chrome window.";

/// Payload emitted to the frontend via Tauri event `"browser-ai-activity"` after a successful
/// AI MCP browser tool call across either the Native or Chrome engine.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserAiActivityEvent {
    pub tool: String,
    pub tab_id: String,
    pub session_key: String,
    pub should_reveal: bool,
}

pub type AiActivityCallback = Arc<dyn Fn(BrowserAiActivityEvent) + Send + Sync>;

/// Pure classifier deciding whether a successful MCP tool call should gently reveal the
/// right-hand Browser tab in the AntiCode UI.
pub fn should_reveal_browser_for_mcp_tool(tool_name: &str, args: &Value) -> bool {
    match tool_name.trim() {
        "browser_navigate"
        | "browser_click"
        | "browser_type"
        | "browser_scroll"
        | "browser_screenshot" => true,
        "browser_tabs" => args
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|a| a.eq_ignore_ascii_case("new") || a.eq_ignore_ascii_case("select")),
        _ => false,
    }
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Cached interactive node reference returned by `browser_snapshot` (`e1`, `e2`, ...).
#[derive(Clone, Debug)]
pub struct SnapshotRefNode {
    pub backend_dom_node_id: i64,
    pub role: String,
    pub name: String,
}

#[derive(Default)]
pub struct SnapshotRefStore {
    by_tab: StdMutex<HashMap<String, HashMap<String, SnapshotRefNode>>>,
}

impl SnapshotRefStore {
    pub fn replace_tab(&self, tab_id: &str, map: HashMap<String, SnapshotRefNode>) {
        if let Ok(mut g) = self.by_tab.lock() {
            g.insert(tab_id.to_owned(), map);
        }
    }

    pub fn lookup(&self, tab_id: &str, ref_id: &str) -> Option<SnapshotRefNode> {
        self.by_tab
            .lock()
            .ok()
            .and_then(|g| g.get(tab_id).and_then(|m| m.get(ref_id).cloned()))
    }

    pub fn clear_tab(&self, tab_id: &str) {
        if let Ok(mut g) = self.by_tab.lock() {
            g.remove(tab_id);
        }
    }
}

/// Abstract executor invoked by the HTTP MCP server so tests can verify HTTP security,
/// handshake, and takeover cancellation independently of a live Chrome binary.
pub trait McpBrowserExecutor: Send + Sync {
    fn resolve_target_tab(&self, requested_tab_id: Option<&str>) -> BoxFuture<'_, Result<String>>;
    fn execute_tool(
        &self,
        tab_id: String,
        tool_name: String,
        arguments: Value,
    ) -> BoxFuture<'_, Result<Value>>;
}

/// Production executor routing between OS-native child WebViews (`NativeWebviewManager`)
/// and headless `ChromeProcessManager` according to the active engine mode and tab prefix.
pub struct LiveMcpBrowserExecutor {
    pub process: ChromeProcessManager,
    pub native: Option<Arc<NativeWebviewManager>>,
    pub engine_mode: Arc<StdRwLock<BrowserEngineMode>>,
    pub security: BrowserSecurityGuard,
    pub refs: Arc<SnapshotRefStore>,
    pub ensure_browser: Arc<dyn Fn() -> BoxFuture<'static, Result<()>> + Send + Sync>,
    pub prefer_remote_chrome: Option<Arc<dyn Fn() -> BoxFuture<'static, bool> + Send + Sync>>,
    pub on_ai_activity: Option<AiActivityCallback>,
}

fn build_ai_activity_event(
    is_native: bool,
    native: Option<&NativeWebviewManager>,
    process: &ChromeProcessManager,
    fallback_tab_id: &str,
    tool_name: &str,
    args: &Value,
) -> BrowserAiActivityEvent {
    let tab_id = if tool_name == "browser_tabs" {
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if action.eq_ignore_ascii_case("new") {
            let active = if is_native {
                native.and_then(NativeWebviewManager::active_tab_id)
            } else {
                process.active_tab_id()
            };
            active.unwrap_or_else(|| fallback_tab_id.to_owned())
        } else if action.eq_ignore_ascii_case("select") {
            args.get("tabId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| fallback_tab_id.to_owned())
        } else {
            fallback_tab_id.to_owned()
        }
    } else {
        fallback_tab_id.to_owned()
    };

    let session_key = if is_native {
        native
            .map(|n| {
                n.tab_session_key(&tab_id)
                    .unwrap_or_else(|| n.active_session_key())
            })
            .unwrap_or_else(|| DEFAULT_BROWSER_SESSION_KEY.to_owned())
    } else {
        process
            .tab_session_key(&tab_id)
            .unwrap_or_else(|| process.active_session_key())
    };

    BrowserAiActivityEvent {
        tool: tool_name.to_owned(),
        tab_id,
        session_key,
        should_reveal: should_reveal_browser_for_mcp_tool(tool_name, args),
    }
}

impl LiveMcpBrowserExecutor {
    fn prefer_native(&self) -> bool {
        let mode = *self.engine_mode.read().unwrap_or_else(|e| e.into_inner());
        if mode != BrowserEngineMode::Native {
            return false;
        }
        let Some(native) = self.native.as_ref() else {
            return false;
        };
        if !native.is_supported() {
            return false;
        }
        // If a remote workspace client opened Chrome tabs on this host while no local native tabs
        // exist, route MCP calls to those active Chrome tabs so remote AI debugging stays in sync.
        if native.list_tabs().is_empty() && !self.process.list_tabs().is_empty() {
            return false;
        }
        true
    }
}

impl McpBrowserExecutor for LiveMcpBrowserExecutor {
    fn resolve_target_tab(&self, requested_tab_id: Option<&str>) -> BoxFuture<'_, Result<String>> {
        let req = requested_tab_id.map(str::to_owned);
        Box::pin(async move {
            let trimmed = req.as_deref().map(str::trim).filter(|s| !s.is_empty());
            if let Some(id) = trimmed
                && is_native_tab_id(id)
            {
                let native = self
                    .native
                    .as_ref()
                    .context("原生浏览器引擎当前不可用。")?;
                return native.resolve_or_create_tab(Some(id)).await;
            }
            if trimmed.is_none() {
                let force_remote_chrome = match &self.prefer_remote_chrome {
                    Some(check) => check().await,
                    None => false,
                };
                if !force_remote_chrome
                    && self.prefer_native()
                    && let Some(native) = self.native.as_ref()
                {
                    return native.resolve_or_create_tab(None).await;
                }
            }

            (self.ensure_browser)().await?;
            let tabs = self.process.list_tabs();
            if let Some(id) = trimmed {
                if tabs.iter().any(|t| t.tab_id == id) {
                    return Ok(id.to_owned());
                }
                bail!("找不到指定的浏览器标签页：'{id}'");
            }
            if let Some(active) = self.process.active_tab_id()
                && tabs.iter().any(|t| t.tab_id == active)
            {
                return Ok(active);
            }
            if let Some(first) = tabs.first() {
                return Ok(first.tab_id.clone());
            }
            let created = self.process.create_tab(Some("about:blank"), None).await?;
            Ok(created.tab_id)
        })
    }

    fn execute_tool(
        &self,
        tab_id: String,
        tool_name: String,
        arguments: Value,
    ) -> BoxFuture<'_, Result<Value>> {
        let on_ai_activity = self.on_ai_activity.clone();
        if is_native_tab_id(&tab_id)
            && let Some(native) = self.native.clone()
        {
            let process = self.process.clone();
            return Box::pin(async move {
                let res = native
                    .execute_mcp_tool(&tab_id, &tool_name, &arguments)
                    .await?;
                if let Some(cb) = on_ai_activity {
                    cb(build_ai_activity_event(
                        true,
                        Some(&native),
                        &process,
                        &tab_id,
                        &tool_name,
                        &arguments,
                    ));
                }
                Ok(res)
            });
        }
        let process = self.process.clone();
        let security = self.security.clone();
        let refs = Arc::clone(&self.refs);
        Box::pin(async move {
            let _mcp_guard = process.begin_mcp_call();
            let res = execute_live_browser_tool(
                &process,
                &security,
                &refs,
                &tab_id,
                &tool_name,
                &arguments,
            )
            .await?;
            if let Some(cb) = on_ai_activity {
                cb(build_ai_activity_event(
                    false,
                    None,
                    &process,
                    &tab_id,
                    &tool_name,
                    &arguments,
                ));
            }
            Ok(res)
        })
    }
}

pub fn generate_mcp_session_token() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|err| anyhow!("Failed generating MCP token: {err}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// Returns the static JSON schema catalogue for all 13 risk-tiered browser MCP tools.
pub fn mcp_tools_catalogue() -> Vec<Value> {
    vec![
        // --- 7 L0 Read-Only tools ---
        json!({
            "name": "browser_state",
            "description": "Read active tab URL, title, viewport, loading state, and full list of open tabs (L0 read-only).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string", "description": "Optional target tab ID; defaults to active tab." }
                }
            }
        }),
        json!({
            "name": "browser_snapshot",
            "description": "Capture a compact Accessibility Tree snapshot with stable short interactive element refs (e1..eN) (L0 read-only).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" },
                    "interactiveOnly": { "type": "boolean", "description": "Only return interactive controls." },
                    "maxNodes": { "type": "integer", "minimum": 10, "maximum": 500, "default": 200 }
                }
            }
        }),
        json!({
            "name": "browser_dom_query",
            "description": "Query DOM nodes by CSS selector returning text, outerHTML, attributes, or bounding box (L0 read-only).",
            "inputSchema": {
                "type": "object",
                "required": ["selector"],
                "properties": {
                    "selector": { "type": "string" },
                    "mode": { "type": "string", "enum": ["text", "outerHTML", "attributes", "box"], "default": "text" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 10 },
                    "maxChars": { "type": "integer", "minimum": 256, "maximum": 32768, "default": 8000 },
                    "tabId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "browser_wait",
            "description": "Wait for a CSS selector, page text, URL substring, or brief delay up to 30s (L0 read-only).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "selector": { "type": "string" },
                    "text": { "type": "string" },
                    "urlContains": { "type": "string" },
                    "networkIdleMs": { "type": "integer", "minimum": 100, "maximum": 10000 },
                    "timeoutMs": { "type": "integer", "minimum": 100, "maximum": 30000, "default": 5000 },
                    "tabId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "browser_screenshot",
            "description": "Capture a viewport or full-page screenshot returned as an MCP image block (L0 read-only).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" },
                    "fullPage": { "type": "boolean", "default": false },
                    "format": { "type": "string", "enum": ["webp", "jpeg", "png"], "default": "webp" },
                    "quality": { "type": "integer", "minimum": 20, "maximum": 100, "default": 75 }
                }
            }
        }),
        json!({
            "name": "browser_console",
            "description": "Read recent browser console logs and uncaught exceptions from the tab ring buffer (L0 read-only).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" },
                    "level": { "type": "string", "enum": ["all", "error", "warn", "info", "log", "debug"], "default": "all" },
                    "sinceSeq": { "type": "integer", "minimum": 0, "default": 0 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 }
                }
            }
        }),
        json!({
            "name": "browser_network",
            "description": "List recent network requests or inspect a single request's redacted headers and response body (L0 read-only).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" },
                    "mode": { "type": "string", "enum": ["list", "detail"], "default": "list" },
                    "requestId": { "type": "string" },
                    "urlFilter": { "type": "string" },
                    "statusFilter": { "type": "integer" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 },
                    "maxBodyBytes": { "type": "integer", "minimum": 1024, "maximum": 65536, "default": 32768 }
                }
            }
        }),
        // --- 5 L1 Interaction tools ---
        json!({
            "name": "browser_tabs",
            "description": "Create, select, or close a browser tab (L1 interaction; use browser_state to list tabs).",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["new", "select", "close"] },
                    "tabId": { "type": "string" },
                    "url": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "browser_navigate",
            "description": "Navigate to a URL or trigger reload/back/forward subject to L3 SSRF & protocol security checks (L1 interaction).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["goto", "reload", "back", "forward"], "default": "goto" },
                    "url": { "type": "string" },
                    "waitUntil": { "type": "string", "enum": ["domcontentloaded", "load", "networkidle"] },
                    "timeoutMs": { "type": "integer", "minimum": 500, "maximum": 30000 },
                    "tabId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "browser_click",
            "description": "Click an element by snapshot ref (preferred), CSS selector, or viewport coordinates (L1 interaction).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ref": { "type": "string" },
                    "selector": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "button": { "type": "string", "enum": ["left", "right", "middle"], "default": "left" },
                    "clickCount": { "type": "integer", "enum": [1, 2], "default": 1 },
                    "tabId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "browser_type",
            "description": "Type text (native Chinese/IME safe via Input.insertText) or send a key to an element (L1 interaction).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ref": { "type": "string" },
                    "selector": { "type": "string" },
                    "text": { "type": "string" },
                    "key": { "type": "string" },
                    "clearFirst": { "type": "boolean", "default": false },
                    "submit": { "type": "boolean", "default": false },
                    "tabId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "browser_scroll",
            "description": "Scroll the page or a matching scrollable container (L1 interaction).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "direction": { "type": "string", "enum": ["up", "down", "left", "right"], "default": "down" },
                    "amount": { "type": "integer", "default": 480 },
                    "deltaX": { "type": "number" },
                    "deltaY": { "type": "number" },
                    "selector": { "type": "string" },
                    "tabId": { "type": "string" }
                }
            }
        }),
        // --- 1 L2 High-Risk JavaScript evaluation tool ---
        json!({
            "name": "browser_eval",
            "description": "Evaluate a JavaScript expression in the active page context (L2 high-risk; result truncated to 16 KiB).",
            "inputSchema": {
                "type": "object",
                "required": ["expression"],
                "properties": {
                    "expression": { "type": "string" },
                    "awaitPromise": { "type": "boolean", "default": true },
                    "tabId": { "type": "string" }
                }
            }
        }),
    ]
}

struct RunningMcpServer {
    port: u16,
    token: String,
    stop_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

/// Manages the lifecycle of the local loopback Streamable HTTP MCP server.
pub struct BrowserMcpServer {
    executor: Arc<dyn McpBrowserExecutor>,
    control_lock: BrowserControlLock,
    forwarded_ports: Arc<StdRwLock<HashMap<u16, usize>>>,
    running: Mutex<Option<RunningMcpServer>>,
}

impl BrowserMcpServer {
    pub fn new(executor: Arc<dyn McpBrowserExecutor>, control_lock: BrowserControlLock) -> Self {
        Self {
            executor,
            control_lock,
            forwarded_ports: Arc::new(StdRwLock::new(HashMap::new())),
            running: Mutex::new(None),
        }
    }

    /// Registers a tunneled loopback port (WSL2 NAT bridge or SSH reverse `tcpip_forward`)
    /// so `Host: 127.0.0.1:<forwarded_port>` passes Gate 2 DNS-rebinding validation.
    pub fn allow_forwarded_port(&self, port: u16) {
        if port == 0 {
            return;
        }
        let mut guard = self
            .forwarded_ports
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard.entry(port).or_insert(0) += 1;
    }

    /// Revokes a previously registered tunneled loopback port (reference-counted).
    pub fn revoke_forwarded_port(&self, port: u16) {
        if port == 0 {
            return;
        }
        let mut guard = self
            .forwarded_ports
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(count) = guard.get_mut(&port) {
            if *count <= 1 {
                guard.remove(&port);
            } else {
                *count -= 1;
            }
        }
    }

    /// Starts the loopback MCP server on `127.0.0.1:0` if not already listening.
    /// Returns `(port, session_token)`.
    pub async fn ensure_started(&self) -> Result<(u16, String)> {
        let mut guard = self.running.lock().await;
        if let Some(ref srv) = *guard {
            return Ok((srv.port, srv.token.clone()));
        }

        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .context("Binding local browser MCP server on 127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let token = generate_mcp_session_token()?;
        let (stop_tx, mut stop_rx) = watch::channel(false);

        let ctx = Arc::new(ServerContext {
            port,
            forwarded_ports: Arc::clone(&self.forwarded_ports),
            token: token.clone(),
            executor: Arc::clone(&self.executor),
            control_lock: self.control_lock.clone(),
            sessions: StdMutex::new(HashSet::new()),
        });

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else {
                            break;
                        };
                        let ctx = Arc::clone(&ctx);
                        let conn_stop = stop_rx.clone();
                        tokio::spawn(async move {
                            let _ = handle_http_connection(stream, ctx, conn_stop).await;
                        });
                    }
                }
            }
        });

        *guard = Some(RunningMcpServer {
            port,
            token: token.clone(),
            stop_tx,
            task,
        });
        Ok((port, token))
    }

    pub async fn endpoint_info(&self) -> Option<(u16, String)> {
        self.running
            .lock()
            .await
            .as_ref()
            .map(|s| (s.port, s.token.clone()))
    }

    pub async fn stop(&self) -> Option<(u16, String)> {
        let prev = self.running.lock().await.take()?;
        let _ = prev.stop_tx.send(true);
        prev.task.abort();
        self.forwarded_ports
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        Some((prev.port, prev.token))
    }
}

struct ServerContext {
    port: u16,
    forwarded_ports: Arc<StdRwLock<HashMap<u16, usize>>>,
    token: String,
    executor: Arc<dyn McpBrowserExecutor>,
    control_lock: BrowserControlLock,
    sessions: StdMutex<HashSet<String>>,
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
    keep_alive: bool,
}

async fn handle_http_connection(
    mut stream: TcpStream,
    ctx: Arc<ServerContext>,
    stop_rx: watch::Receiver<bool>,
) -> Result<()> {
    let mut read_buf = Vec::with_capacity(4096);
    loop {
        if *stop_rx.borrow() {
            break;
        }
        let req = match read_one_http_request(&mut stream, &mut read_buf).await {
            Ok(Some(r)) => r,
            Ok(None) => break,
            Err(HttpReadError::PayloadTooLarge) => {
                write_http_response(
                    &mut stream,
                    413,
                    "Payload Too Large",
                    &[],
                    br#"{"error":"Request body exceeds 1 MiB limit"}"#,
                    false,
                )
                .await?;
                break;
            }
            Err(HttpReadError::BadRequest(msg)) => {
                let body = json!({ "error": msg }).to_string();
                write_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    &[],
                    body.as_bytes(),
                    false,
                )
                .await?;
                break;
            }
            Err(HttpReadError::ClosedOrTimeout) => break,
        };

        let keep_alive = req.keep_alive;
        let (status, reason, extra_headers, resp_body) = process_http_request(&ctx, req).await;
        write_http_response(
            &mut stream,
            status,
            reason,
            &extra_headers,
            &resp_body,
            keep_alive,
        )
        .await?;
        if !keep_alive {
            break;
        }
    }
    let _ = stream.shutdown().await;
    Ok(())
}

enum HttpReadError {
    ClosedOrTimeout,
    BadRequest(String),
    PayloadTooLarge,
}

async fn read_one_http_request(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
) -> std::result::Result<Option<ParsedHttpRequest>, HttpReadError> {
    let mut tmp = [0u8; 4096];

    // 1. Read until `\r\n\r\n`.
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > MAX_MCP_HEADER_BYTES {
            return Err(HttpReadError::BadRequest("HTTP headers too large".into()));
        }
        let n = match timeout(Duration::from_secs(30), stream.read(&mut tmp)).await {
            Ok(Ok(0)) => {
                if buf.is_empty() {
                    return Ok(None);
                }
                return Err(HttpReadError::ClosedOrTimeout);
            }
            Ok(Ok(n)) => n,
            _ => return Err(HttpReadError::ClosedOrTimeout),
        };
        buf.extend_from_slice(&tmp[..n]);
    };

    // 2. Parse with `httparse`.
    let (method, path, headers, is_chunked, content_len, keep_alive) = {
        let mut raw_headers = [httparse::EMPTY_HEADER; 64];
        let mut parsed = httparse::Request::new(&mut raw_headers);
        match parsed.parse(&buf[..header_end]) {
            Ok(httparse::Status::Complete(_)) => {}
            _ => return Err(HttpReadError::BadRequest("Malformed HTTP request".into())),
        }
        let method = parsed.method.unwrap_or("").to_ascii_uppercase();
        let path = parsed.path.unwrap_or("/").to_owned();
        let version = parsed.version.unwrap_or(1);
        let mut map = HashMap::new();
        for h in parsed.headers.iter() {
            if h.name.is_empty() {
                continue;
            }
            let key = h.name.to_ascii_lowercase();
            let val = String::from_utf8_lossy(h.value).trim().to_owned();
            map.insert(key, val);
        }
        let is_chunked = map
            .get("transfer-encoding")
            .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
        let content_len = match map.get("content-length") {
            Some(v) => v
                .parse::<usize>()
                .map_err(|_| HttpReadError::BadRequest("Invalid Content-Length".into()))?,
            None => 0,
        };
        if content_len > MAX_MCP_BODY_BYTES {
            return Err(HttpReadError::PayloadTooLarge);
        }
        let conn = map
            .get("connection")
            .map(|v| v.to_ascii_lowercase())
            .unwrap_or_default();
        let keep_alive = if version == 0 {
            conn.contains("keep-alive")
        } else {
            !conn.contains("close")
        };
        (method, path, map, is_chunked, content_len, keep_alive)
    };

    buf.drain(..header_end);

    // 3. Read body (chunked or Content-Length).
    let body = if is_chunked {
        read_chunked_body(stream, buf).await?
    } else if content_len > 0 {
        while buf.len() < content_len {
            let n = match timeout(Duration::from_secs(15), stream.read(&mut tmp)).await {
                Ok(Ok(0)) => return Err(HttpReadError::ClosedOrTimeout),
                Ok(Ok(n)) => n,
                _ => return Err(HttpReadError::ClosedOrTimeout),
            };
            buf.extend_from_slice(&tmp[..n]);
        }
        buf.drain(..content_len).collect()
    } else {
        Vec::new()
    };

    Ok(Some(ParsedHttpRequest {
        method,
        path,
        headers,
        body,
        keep_alive,
    }))
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    buf: &mut Vec<u8>,
) -> std::result::Result<Vec<u8>, HttpReadError> {
    let mut out = Vec::new();
    let mut tmp = [0u8; 4096];
    loop {
        let crlf_pos = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            let n = match timeout(Duration::from_secs(15), stream.read(&mut tmp)).await {
                Ok(Ok(0)) => return Err(HttpReadError::ClosedOrTimeout),
                Ok(Ok(n)) => n,
                _ => return Err(HttpReadError::ClosedOrTimeout),
            };
            buf.extend_from_slice(&tmp[..n]);
            if buf.len() > MAX_MCP_BODY_BYTES + 4096 {
                return Err(HttpReadError::PayloadTooLarge);
            }
        };

        let size_line = String::from_utf8_lossy(&buf[..crlf_pos]).into_owned();
        buf.drain(..crlf_pos + 2);
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(hex_part, 16)
            .map_err(|_| HttpReadError::BadRequest("Invalid chunk size".into()))?;
        if chunk_len == 0 {
            // Drain trailing CRLF after 0-chunk.
            while buf.len() < 2 {
                let n = match timeout(Duration::from_secs(5), stream.read(&mut tmp)).await {
                    Ok(Ok(0)) => break,
                    Ok(Ok(n)) => n,
                    _ => break,
                };
                buf.extend_from_slice(&tmp[..n]);
            }
            if buf.starts_with(b"\r\n") {
                buf.drain(..2);
            }
            break;
        }
        if out.len().saturating_add(chunk_len) > MAX_MCP_BODY_BYTES {
            return Err(HttpReadError::PayloadTooLarge);
        }
        while buf.len() < chunk_len + 2 {
            let n = match timeout(Duration::from_secs(15), stream.read(&mut tmp)).await {
                Ok(Ok(0)) => return Err(HttpReadError::ClosedOrTimeout),
                Ok(Ok(n)) => n,
                _ => return Err(HttpReadError::ClosedOrTimeout),
            };
            buf.extend_from_slice(&tmp[..n]);
        }
        out.extend_from_slice(&buf[..chunk_len]);
        buf.drain(..chunk_len + 2);
    }
    Ok(out)
}

fn is_allowed_host(
    host_header: Option<&str>,
    local_port: u16,
    forwarded_ports: &StdRwLock<HashMap<u16, usize>>,
) -> bool {
    let Some(raw) = host_header.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let lower = raw.to_ascii_lowercase();
    let (host_part, port_str) = if let Some(rest) = lower.strip_prefix("[::1]:") {
        ("[::1]", rest)
    } else if let Some((h, p)) = lower.rsplit_once(':') {
        (h, p)
    } else {
        return false;
    };
    if !matches!(host_part, "127.0.0.1" | "localhost" | "[::1]") {
        return false;
    }
    let Ok(port) = port_str.parse::<u16>() else {
        return false;
    };
    if port == local_port {
        return true;
    }
    forwarded_ports
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(&port)
}

fn has_valid_bearer_token(headers: &HashMap<String, String>, expected_token: &str) -> bool {
    let Some(auth) = headers.get("authorization") else {
        return false;
    };
    let trimmed = auth.trim();
    if trimmed.len() <= 7 || !trimmed[..7].eq_ignore_ascii_case("bearer ") {
        return false;
    }
    let provided = trimmed[7..].trim();
    constant_time_eq_str(provided, expected_token)
}

async fn process_http_request(
    ctx: &Arc<ServerContext>,
    req: ParsedHttpRequest,
) -> (u16, &'static str, Vec<(String, String)>, Vec<u8>) {
    // Gate 1: Reject any non-empty Origin header immediately (no CORS headers).
    if req
        .headers
        .get("origin")
        .is_some_and(|o| !o.trim().is_empty())
    {
        return (
            403,
            "Forbidden",
            vec![],
            br#"{"error":"Cross-origin requests are forbidden"}"#.to_vec(),
        );
    }

    // Gate 2: Strict Host header validation against DNS Rebinding (allows local + registered tunnel ports).
    if !is_allowed_host(
        req.headers.get("host").map(String::as_str),
        ctx.port,
        &ctx.forwarded_ports,
    ) {
        return (
            403,
            "Forbidden",
            vec![],
            br#"{"error":"Invalid Host header"}"#.to_vec(),
        );
    }

    let path_only = req.path.split('?').next().unwrap_or(&req.path);
    if path_only != "/mcp" {
        return (
            404,
            "Not Found",
            vec![],
            br#"{"error":"Endpoint not found"}"#.to_vec(),
        );
    }

    // Gate 3: Constant-time Bearer Token check (unauthenticated HEAD returns 401 for probe compatibility).
    if !has_valid_bearer_token(&req.headers, &ctx.token) {
        return (
            401,
            "Unauthorized",
            vec![("WWW-Authenticate".to_owned(), "Bearer".to_owned())],
            if req.method == "HEAD" {
                Vec::new()
            } else {
                br#"{"error":"Unauthorized"}"#.to_vec()
            },
        );
    }

    match req.method.as_str() {
        "HEAD" => (200, "OK", vec![], Vec::new()),
        "GET" => (
            405,
            "Method Not Allowed",
            vec![("Allow".to_owned(), "POST, DELETE, HEAD".to_owned())],
            Vec::new(),
        ),
        "DELETE" => {
            if let Some(sid) = req.headers.get("mcp-session-id")
                && let Ok(mut guard) = ctx.sessions.lock()
            {
                guard.remove(sid);
            }
            (200, "OK", vec![], Vec::new())
        }
        "POST" => {
            let ct_ok = req
                .headers
                .get("content-type")
                .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("application/json"));
            if !ct_ok {
                return (
                    415,
                    "Unsupported Media Type",
                    vec![],
                    br#"{"error":"Content-Type must be application/json"}"#.to_vec(),
                );
            }
            let payload: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(err) => {
                    let body = json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32700, "message": format!("Parse error: {err}") }
                    })
                    .to_string();
                    return (400, "Bad Request", vec![], body.into_bytes());
                }
            };
            handle_mcp_jsonrpc(ctx, &req.headers, payload).await
        }
        _ => (
            405,
            "Method Not Allowed",
            vec![("Allow".to_owned(), "POST, DELETE, HEAD".to_owned())],
            Vec::new(),
        ),
    }
}

async fn handle_mcp_jsonrpc(
    ctx: &Arc<ServerContext>,
    headers: &HashMap<String, String>,
    req: Value,
) -> (u16, &'static str, Vec<(String, String)>, Vec<u8>) {
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let id = req.get("id").cloned();

    // JSON-RPC notifications (including `notifications/initialized`) return 202 Accepted.
    if id.is_none() || matches!(id, Some(Value::Null)) && method.starts_with("notifications/") {
        return (202, "Accepted", vec![], Vec::new());
    }
    let req_id = id.unwrap_or(Value::Null);
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    let mut extra_headers = Vec::new();
    if let Some(sid) = headers.get("mcp-session-id") {
        extra_headers.push(("Mcp-Session-Id".to_owned(), sid.clone()));
    }

    let reply = match method {
        // LS 2.43.0 probes `server/discover` before `initialize`; returning -32601 cleanly
        // triggers standard Streamable HTTP `initialize` handshake (verified in Phase 0).
        "server/discover" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": { "code": -32601, "message": "Method not found" }
        }),
        "initialize" => {
            let session_id = format!("agb-{}", Uuid::new_v4().simple());
            if let Ok(mut guard) = ctx.sessions.lock() {
                guard.insert(session_id.clone());
            }
            extra_headers.clear();
            extra_headers.push(("Mcp-Session-Id".to_owned(), session_id));
            let proto = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_PROTOCOL_VERSION);
            json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": proto,
                    "capabilities": {
                        "tools": {}
                    },
                    "serverInfo": {
                        "name": BROWSER_MCP_SERVER_NAME,
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                    "instructions": BROWSER_MCP_SERVER_INSTRUCTIONS,
                }
            })
        }
        "ping" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "tools": mcp_tools_catalogue()
            }
        }),
        "tools/call" => {
            let tool_name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let cascade_id = params
                .pointer("/_meta/cascadeId")
                .and_then(Value::as_str)
                .unwrap_or("mcp")
                .to_owned();

            let Some(tier) = classify_browser_mcp_tool(Some(BROWSER_MCP_SERVER_NAME), Some(tool_name)) else {
                let body = json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32602, "message": format!("Unknown browser MCP tool '{tool_name}'") }
                })
                .to_string();
                return (200, "OK", extra_headers, body.into_bytes());
            };

            // Block creating new tabs via `browser_tabs(action="new")` whenever ANY tab is
            // under HumanTakeover so AI cannot escape takeover by spawning a parallel tab.
            let is_new_tab_action = tool_name == "browser_tabs"
                && arguments
                    .get("action")
                    .and_then(Value::as_str)
                    .is_some_and(|a| a.trim().eq_ignore_ascii_case("new"));
            if is_new_tab_action && ctx.control_lock.any_human_takeover().is_some() {
                let body = json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "isError": true,
                        "content": [{
                            "type": "text",
                            "text": format!("{ERR_HUMAN_TAKEOVER}: 用户已手动接管浏览器，当前暂停新建标签页与 AI 浏览器操作，请等待用户点击「交还 AI」。")
                        }]
                    }
                })
                .to_string();
                return (200, "OK", extra_headers, body.into_bytes());
            }

            let req_tab_id = arguments.get("tabId").and_then(Value::as_str);
            let tab_id = match ctx.executor.resolve_target_tab(req_tab_id).await {
                Ok(t) => t,
                Err(err) => {
                    let body = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "isError": true,
                            "content": [{ "type": "text", "text": format!("{err:#}") }]
                        }
                    })
                    .to_string();
                    return (200, "OK", extra_headers, body.into_bytes());
                }
            };

            // Enforce Decision 1: HumanTakeover blocks L0 + L1 + L2 with ERR_HUMAN_TAKEOVER.
            let guard = match ctx
                .control_lock
                .begin_ai_action(&tab_id, cascade_id, tool_name, tier)
            {
                Ok(g) => g,
                Err(lock_err) => {
                    let body = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "isError": true,
                            "content": [{ "type": "text", "text": lock_err.to_string() }]
                        }
                    })
                    .to_string();
                    return (200, "OK", extra_headers, body.into_bytes());
                }
            };

            let mut cancel_rx = guard.cancel_receiver();
            let exec_fut = ctx
                .executor
                .execute_tool(tab_id.clone(), tool_name.to_owned(), arguments);

            let tool_result = tokio::select! {
                biased;
                _ = async {
                    while !*cancel_rx.borrow() {
                        if cancel_rx.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => {
                    Err(anyhow!("{ERR_HUMAN_TAKEOVER}: 用户已手动接管浏览器，已立即中止本次 AI 操作。"))
                }
                res = exec_fut => res,
            };

            drop(guard);

            match tool_result {
                Ok(mcp_result) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": mcp_result,
                }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "isError": true,
                        "content": [{ "type": "text", "text": format!("{err:#}") }]
                    }
                }),
            }
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": { "code": -32601, "message": format!("Method '{other}' not supported") }
        }),
    };

    let bytes = serde_json::to_vec(&reply).unwrap_or_else(|_| b"{}".to_vec());
    (200, "OK", extra_headers, bytes)
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra_headers: &[(String, String)],
    body: &[u8],
    keep_alive: bool,
) -> Result<()> {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Connection: {}\r\n",
        body.len(),
        if keep_alive { "keep-alive" } else { "close" }
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await?;
    Ok(())
}

fn text_tool_result(val: Value) -> Value {
    let text = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
    json!({
        "content": [{ "type": "text", "text": text }]
    })
}

async fn execute_live_browser_tool(
    process: &ChromeProcessManager,
    security: &BrowserSecurityGuard,
    refs: &Arc<SnapshotRefStore>,
    tab_id: &str,
    tool_name: &str,
    args: &Value,
) -> Result<Value> {
    let resolver = SystemDnsResolver;
    match tool_name {
        "browser_state" => {
            let tabs = process.list_tabs();
            let active_tab_id = process.active_tab_id();
            let current = process.get_tab_info(tab_id);
            Ok(text_tool_result(json!({
                "lifecycle": process.lifecycle_state(),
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
                .clamp(10, 500) as usize;

            let ax = process
                .send_tab_cdp(tab_id, "Accessibility.getFullAXTree", json!({}))
                .await?;
            let mut ref_map = HashMap::new();
            let mut compact_nodes = Vec::new();
            let mut ref_counter = 0usize;

            if let Some(nodes) = ax.get("nodes").and_then(Value::as_array) {
                for node in nodes {
                    if compact_nodes.len() >= max_nodes {
                        break;
                    }
                    if node.get("ignored").and_then(Value::as_bool).unwrap_or(false) {
                        continue;
                    }
                    let role = node
                        .pointer("/role/value")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let name = node
                        .pointer("/name/value")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_owned();
                    let is_interactive = matches!(
                        role.as_str(),
                        "button"
                            | "link"
                            | "textbox"
                            | "searchbox"
                            | "combobox"
                            | "checkbox"
                            | "radio"
                            | "tab"
                            | "menuitem"
                            | "option"
                            | "switch"
                            | "slider"
                    );
                    if interactive_only && !is_interactive {
                        continue;
                    }
                    if !is_interactive && name.is_empty() {
                        continue;
                    }

                    let mut is_password = false;
                    if let Some(props) = node.get("properties").and_then(Value::as_array) {
                        for p in props {
                            if p.get("name").and_then(Value::as_str) == Some("inputType")
                                && p.pointer("/value/value").and_then(Value::as_str)
                                    == Some("password")
                            {
                                is_password = true;
                            }
                        }
                    }

                    let mut item = json!({
                        "role": role,
                        "name": redact_secret_text(&truncate_utf8(&name, 200)),
                    });
                    if let Some(val_str) = node.pointer("/value/value").and_then(Value::as_str)
                        && !val_str.is_empty()
                    {
                        item["value"] = Value::String(if is_password {
                            "[REDACTED_PASSWORD]".to_owned()
                        } else {
                            redact_secret_text(&truncate_utf8(val_str, 200))
                        });
                    }
                    if is_interactive
                        && let Some(backend_id) =
                            node.get("backendDOMNodeId").and_then(Value::as_i64)
                    {
                        ref_counter += 1;
                        let ref_id = format!("e{ref_counter}");
                        ref_map.insert(
                            ref_id.clone(),
                            SnapshotRefNode {
                                backend_dom_node_id: backend_id,
                                role: role.clone(),
                                name: name.clone(),
                            },
                        );
                        item["ref"] = Value::String(ref_id);
                    }
                    compact_nodes.push(item);
                }
            }
            refs.replace_tab(tab_id, ref_map);
            let current = process.get_tab_info(tab_id);
            Ok(text_tool_result(json!({
                "tabId": tab_id,
                "url": current.as_ref().map(|t| t.url.as_str()).unwrap_or(""),
                "title": current.as_ref().map(|t| t.title.as_str()).unwrap_or(""),
                "nodeCount": compact_nodes.len(),
                "nodes": compact_nodes,
            })))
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
            let sel_json = serde_json::to_string(selector)?;
            let mode_json = serde_json::to_string(mode)?;
            let expr = format!(
                r#"(() => {{
                    const nodes = Array.from(document.querySelectorAll({sel_json})).slice(0, {limit});
                    const mode = {mode_json};
                    return nodes.map((el) => {{
                        const isPwd = el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password';
                        if (mode === 'box') {{
                            const r = el.getBoundingClientRect();
                            return {{ tag: el.tagName.toLowerCase(), x: r.x, y: r.y, width: r.width, height: r.height }};
                        }}
                        if (mode === 'attributes') {{
                            const attrs = {{}};
                            for (const a of el.attributes || []) {{
                                attrs[a.name] = (isPwd && a.name === 'value') ? '[REDACTED]' : a.value;
                            }}
                            return {{ tag: el.tagName.toLowerCase(), attributes: attrs }};
                        }}
                        if (mode === 'outerHTML') {{
                            return isPwd ? '<input type="password" value="[REDACTED]">' : el.outerHTML;
                        }}
                        return isPwd ? '[REDACTED_PASSWORD]' : (el.innerText ?? el.textContent ?? '');
                    }});
                }})()"#
            );
            let res = process
                .send_tab_cdp(
                    tab_id,
                    "Runtime.evaluate",
                    json!({ "expression": expr, "returnByValue": true }),
                )
                .await?;
            let value = res.pointer("/result/value").cloned().unwrap_or(json!([]));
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
                tokio::time::sleep(Duration::from_millis(idle_ms.unwrap_or(500).min(timeout_ms)))
                    .await;
                return Ok(text_tool_result(json!({
                    "matched": true,
                    "tab": process.get_tab_info(tab_id),
                })));
            }

            let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
            let mut matched = false;
            while tokio::time::Instant::now() < deadline {
                if let Some(needle) = url_contains {
                    let url_ok = process
                        .get_tab_info(tab_id)
                        .is_some_and(|t| t.url.contains(needle));
                    if url_ok && selector.is_none() && text.is_none() {
                        matched = true;
                        break;
                    }
                }
                if selector.is_some() || text.is_some() {
                    let sel_q = serde_json::to_string(&selector)?;
                    let txt_q = serde_json::to_string(&text)?;
                    let check_expr = format!(
                        r#"(() => {{
                            const sel = {sel_q};
                            const txt = {txt_q};
                            const okSel = !sel || Boolean(document.querySelector(sel));
                            const okTxt = !txt || ((document.body?.innerText || '').includes(txt));
                            return okSel && okTxt;
                        }})()"#
                    );
                    if let Ok(r) = process
                        .send_tab_cdp(
                            tab_id,
                            "Runtime.evaluate",
                            json!({ "expression": check_expr, "returnByValue": true }),
                        )
                        .await
                        && r.pointer("/result/value").and_then(Value::as_bool) == Some(true)
                    {
                        matched = true;
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
            Ok(text_tool_result(json!({
                "matched": matched,
                "tab": process.get_tab_info(tab_id),
            })))
        }

        "browser_screenshot" => {
            let format = args.get("format").and_then(Value::as_str).unwrap_or("webp");
            let quality = args
                .get("quality")
                .and_then(Value::as_u64)
                .unwrap_or(75)
                .clamp(20, 100) as u8;
            let full_page = args
                .get("fullPage")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let data_b64 = process
                .capture_screenshot(tab_id, format, quality, full_page)
                .await?;
            let mime = match format.to_ascii_lowercase().as_str() {
                "png" => "image/png",
                "jpeg" | "jpg" => "image/jpeg",
                _ => "image/webp",
            };
            Ok(json!({
                "content": [{
                    "type": "image",
                    "data": data_b64,
                    "mimeType": mime
                }]
            }))
        }

        "browser_console" => {
            let level = args.get("level").and_then(Value::as_str);
            let since_seq = args.get("sinceSeq").and_then(Value::as_u64).unwrap_or(0);
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, 200) as usize;
            let entries: Vec<Value> = process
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
                let mut body_res = process
                    .get_network_response_body(tab_id, req_id, max_bytes)
                    .await?;
                if !body_res.base64_encoded {
                    body_res.body = redact_secret_text(&body_res.body);
                }
                let meta = process
                    .network_entries(tab_id, None, None, 300)
                    .into_iter()
                    .find(|n| n.request_id == req_id)
                    .map(|mut n| {
                        n.request_headers = redact_headers(&n.request_headers);
                        n.response_headers = redact_headers(&n.response_headers);
                        n
                    });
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
            let entries: Vec<Value> = process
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
                    security
                        .validate_navigation_url_with_dns(url, &resolver)
                        .await
                        .map_err(|r| anyhow!("{r}"))?;
                    let tab = process
                        .create_tab(Some(url), Some(ViewportSpec::default()))
                        .await?;
                    Ok(text_tool_result(json!({ "tab": tab })))
                }
                "select" => {
                    let target = args
                        .get("tabId")
                        .and_then(Value::as_str)
                        .unwrap_or(tab_id);
                    let tab = process.activate_tab(target).await?;
                    Ok(text_tool_result(json!({ "tab": tab })))
                }
                "close" => {
                    let target = args
                        .get("tabId")
                        .and_then(Value::as_str)
                        .unwrap_or(tab_id);
                    process.close_tab(target).await?;
                    Ok(text_tool_result(json!({
                        "closed": target,
                        "activeTabId": process.active_tab_id(),
                    })))
                }
                other => bail!("Unsupported browser_tabs action '{other}'."),
            }
        }

        "browser_navigate" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("goto");
            let url = args.get("url").and_then(Value::as_str);
            if action == "goto" {
                let raw_url = url.context("browser_navigate(action='goto') requires 'url'.")?;
                security
                    .validate_navigation_url_with_dns(raw_url, &resolver)
                    .await
                    .map_err(|r| anyhow!("{r}"))?;
            }
            let info = process.navigate_tab(tab_id, action, url).await?;
            Ok(text_tool_result(json!({ "tab": info })))
        }

        "browser_click" => {
            let (x, y, w, h) = resolve_element_point(process, refs, tab_id, args).await?;
            let button = args
                .get("button")
                .and_then(Value::as_str)
                .unwrap_or("left")
                .to_owned();
            let click_count = args.get("clickCount").and_then(Value::as_i64).unwrap_or(1) as i32;

            process.emit_ai_highlight(tab_id, "click", x, y, w, h);
            process
                .dispatch_mouse(
                    tab_id,
                    MouseDispatchInput {
                        event_type: "mouseMoved".to_owned(),
                        x,
                        y,
                        button: "none".to_owned(),
                        click_count: 0,
                        modifiers: 0,
                    },
                )
                .await?;
            process
                .dispatch_mouse(
                    tab_id,
                    MouseDispatchInput {
                        event_type: "mousePressed".to_owned(),
                        x,
                        y,
                        button: button.clone(),
                        click_count,
                        modifiers: 0,
                    },
                )
                .await?;
            process
                .dispatch_mouse(
                    tab_id,
                    MouseDispatchInput {
                        event_type: "mouseReleased".to_owned(),
                        x,
                        y,
                        button,
                        click_count,
                        modifiers: 0,
                    },
                )
                .await?;
            Ok(text_tool_result(json!({ "clicked": { "x": x, "y": y } })))
        }

        "browser_type" => {
            if args.get("ref").is_some() || args.get("selector").is_some() {
                let (x, y, w, h) = resolve_element_point(process, refs, tab_id, args).await?;
                process.emit_ai_highlight(tab_id, "type", x, y, w, h);
                process
                    .dispatch_mouse(
                        tab_id,
                        MouseDispatchInput {
                            event_type: "mousePressed".to_owned(),
                            x,
                            y,
                            button: "left".to_owned(),
                            click_count: 1,
                            modifiers: 0,
                        },
                    )
                    .await?;
                process
                    .dispatch_mouse(
                        tab_id,
                        MouseDispatchInput {
                            event_type: "mouseReleased".to_owned(),
                            x,
                            y,
                            button: "left".to_owned(),
                            click_count: 1,
                            modifiers: 0,
                        },
                    )
                    .await?;
            }
            if args
                .get("clearFirst")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                let _ = process
                    .send_tab_cdp(
                        tab_id,
                        "Runtime.evaluate",
                        json!({
                            "expression": "(() => { const el = document.activeElement; if (el && 'value' in el) { el.value = ''; el.dispatchEvent(new Event('input', {bubbles:true})); } })()"
                        }),
                    )
                    .await;
            }
            if let Some(text) = args.get("text").and_then(Value::as_str)
                && !text.is_empty()
            {
                process.insert_text(tab_id, text).await?;
            }
            if let Some(key) = args.get("key").and_then(Value::as_str)
                && !key.is_empty()
            {
                send_simple_key(process, tab_id, key).await?;
            }
            if args.get("submit").and_then(Value::as_bool).unwrap_or(false) {
                send_simple_key(process, tab_id, "Enter").await?;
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
            let (px, py) = if args.get("selector").is_some() {
                let (x, y, _, _) = resolve_element_point(process, refs, tab_id, args).await?;
                (x, y)
            } else {
                let info = process.get_tab_info(tab_id);
                (
                    info.as_ref().map(|t| t.viewport_width as f64 / 2.0).unwrap_or(640.0),
                    info.as_ref().map(|t| t.viewport_height as f64 / 2.0).unwrap_or(400.0),
                )
            };
            process.dispatch_wheel(tab_id, px, py, dx, dy, 0).await?;
            Ok(text_tool_result(json!({ "scrolled": { "deltaX": dx, "deltaY": dy } })))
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
            let res = process
                .send_tab_cdp(
                    tab_id,
                    "Runtime.evaluate",
                    json!({
                        "expression": expression,
                        "awaitPromise": await_promise,
                        "returnByValue": true,
                    }),
                )
                .await?;
            if let Some(exc) = res.get("exceptionDetails") {
                bail!("JavaScript exception: {}", redact_secret_text(&exc.to_string()));
            }
            let val = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
            let raw = serde_json::to_string_pretty(&val)?;
            let safe = truncate_utf8(&redact_secret_text(&raw), MAX_EVAL_RESULT_BYTES);
            Ok(json!({ "content": [{ "type": "text", "text": safe }] }))
        }

        other => bail!("Unsupported browser MCP tool '{other}'."),
    }
}

async fn resolve_element_point(
    process: &ChromeProcessManager,
    refs: &Arc<SnapshotRefStore>,
    tab_id: &str,
    args: &Value,
) -> Result<(f64, f64, f64, f64)> {
    if let Some(ref_id) = args.get("ref").and_then(Value::as_str) {
        let node = refs
            .lookup(tab_id, ref_id)
            .with_context(|| format!("未找到元素引用 '{ref_id}'，请先调用 browser_snapshot 刷新。"))?;
        let _ = process
            .send_tab_cdp(
                tab_id,
                "DOM.scrollIntoViewIfNeeded",
                json!({ "backendNodeId": node.backend_dom_node_id }),
            )
            .await;
        let box_res = process
            .send_tab_cdp(
                tab_id,
                "DOM.getBoxModel",
                json!({ "backendNodeId": node.backend_dom_node_id }),
            )
            .await?;
        if let Some(quad) = box_res.pointer("/model/border").and_then(Value::as_array)
            && quad.len() >= 8
        {
            let x1 = quad[0].as_f64().unwrap_or(0.0);
            let y1 = quad[1].as_f64().unwrap_or(0.0);
            let x2 = quad[4].as_f64().unwrap_or(x1);
            let y2 = quad[5].as_f64().unwrap_or(y1);
            return Ok(((x1 + x2) / 2.0, (y1 + y2) / 2.0, (x2 - x1).abs(), (y2 - y1).abs()));
        }
    }

    if let Some(selector) = args.get("selector").and_then(Value::as_str) {
        let sel_json = serde_json::to_string(selector)?;
        let expr = format!(
            r#"(() => {{
                const el = document.querySelector({sel_json});
                if (!el) return null;
                el.scrollIntoView({{ block: 'center', inline: 'center', behavior: 'instant' }});
                const r = el.getBoundingClientRect();
                return {{ x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }};
            }})()"#
        );
        let res = process
            .send_tab_cdp(
                tab_id,
                "Runtime.evaluate",
                json!({ "expression": expr, "returnByValue": true }),
            )
            .await?;
        let val = res
            .pointer("/result/value")
            .filter(|v| v.is_object())
            .with_context(|| format!("未在页面中找到选择器 '{selector}' 对应的元素。"))?;
        let x = val.get("x").and_then(Value::as_f64).unwrap_or(0.0);
        let y = val.get("y").and_then(Value::as_f64).unwrap_or(0.0);
        let w = val.get("width").and_then(Value::as_f64).unwrap_or(24.0);
        let h = val.get("height").and_then(Value::as_f64).unwrap_or(24.0);
        return Ok((x, y, w, h));
    }

    if let (Some(x), Some(y)) = (
        args.get("x").and_then(Value::as_f64),
        args.get("y").and_then(Value::as_f64),
    ) {
        return Ok((x, y, 24.0, 24.0));
    }

    bail!("必须提供 ref、selector 或 (x, y) 坐标。")
}

async fn send_simple_key(process: &ChromeProcessManager, tab_id: &str, key: &str) -> Result<()> {
    let (vk, code, text) = match key {
        "Enter" => (Some(13), "Enter", Some("\r".to_owned())),
        "Tab" => (Some(9), "Tab", None),
        "Escape" => (Some(27), "Escape", None),
        "Backspace" => (Some(8), "Backspace", None),
        "ArrowDown" => (Some(40), "ArrowDown", None),
        "ArrowUp" => (Some(38), "ArrowUp", None),
        other => (None, other, None),
    };
    process
        .dispatch_key(
            tab_id,
            KeyDispatchInput {
                event_type: "keyDown".to_owned(),
                key: key.to_owned(),
                code: code.to_owned(),
                text,
                windows_virtual_key_code: vk,
                modifiers: 0,
                semantic_command: None,
            },
        )
        .await?;
    process
        .dispatch_key(
            tab_id,
            KeyDispatchInput {
                event_type: "keyUp".to_owned(),
                key: key.to_owned(),
                code: code.to_owned(),
                text: None,
                windows_virtual_key_code: vk,
                modifiers: 0,
                semantic_command: None,
            },
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approval_policy::{
        BROWSER_L0_READONLY_MCP_TOOLS, BROWSER_L1_INTERACTION_MCP_TOOLS, BROWSER_L2_EXEC_MCP_TOOLS,
    };

    struct MockExecutor {
        delay_ms: u64,
    }

    impl McpBrowserExecutor for MockExecutor {
        fn resolve_target_tab(&self, requested: Option<&str>) -> BoxFuture<'_, Result<String>> {
            let tab = requested.unwrap_or("tab-1").to_owned();
            Box::pin(async move { Ok(tab) })
        }

        fn execute_tool(
            &self,
            tab_id: String,
            tool_name: String,
            args: Value,
        ) -> BoxFuture<'_, Result<Value>> {
            let delay = self.delay_ms;
            Box::pin(async move {
                if delay > 0 {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
                Ok(text_tool_result(json!({
                    "tabId": tab_id,
                    "tool": tool_name,
                    "args": args,
                })))
            })
        }
    }

    #[test]
    fn catalogue_matches_approval_policy_13_tools_1_to_1() {
        let tools = mcp_tools_catalogue();
        assert_eq!(tools.len(), 13);
        let mut expected: HashSet<&str> = HashSet::new();
        expected.extend(BROWSER_L0_READONLY_MCP_TOOLS);
        expected.extend(BROWSER_L1_INTERACTION_MCP_TOOLS);
        expected.extend(BROWSER_L2_EXEC_MCP_TOOLS);
        assert_eq!(expected.len(), 13);

        for t in &tools {
            let name = t["name"].as_str().unwrap();
            assert!(
                expected.remove(name),
                "Unexpected or duplicate MCP tool '{name}'"
            );
            assert!(classify_browser_mcp_tool(Some(BROWSER_MCP_SERVER_NAME), Some(name)).is_some());
        }
        assert!(expected.is_empty());
    }

    #[tokio::test]
    async fn enforces_auth_host_origin_handshake_and_human_takeover_blocking() {
        let lock = BrowserControlLock::new();
        let srv = BrowserMcpServer::new(Arc::new(MockExecutor { delay_ms: 0 }), lock.clone());
        let (port, token) = srv.ensure_started().await.unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://127.0.0.1:{port}/mcp");

        // 1. Unauthenticated HEAD returns 401 (compatible with probe_mcp_server < 500)
        let r_head = client.head(&url).send().await.unwrap();
        assert_eq!(r_head.status().as_u16(), 401);

        // 2. Non-empty Origin header is rejected with 403 and zero CORS headers
        let r_origin = client
            .post(&url)
            .header("Origin", "https://evil.example")
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_origin.status().as_u16(), 403);
        assert!(r_origin.headers().get("access-control-allow-origin").is_none());

        // 3. Invalid Host header (DNS rebinding) rejected with 403
        let mut raw_tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let bad_host = format!(
            "POST /mcp HTTP/1.1\r\nHost: evil.rebind.local:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
        );
        raw_tcp.write_all(bad_host.as_bytes()).await.unwrap();
        let mut resp_bytes = Vec::new();
        raw_tcp.read_to_end(&mut resp_bytes).await.unwrap();
        assert!(String::from_utf8_lossy(&resp_bytes).starts_with("HTTP/1.1 403"));

        // 4. Phase 0 exact LS 2.43.0 handshake: server/discover -> initialize -> GET 405 -> initialized 202 -> tools/list
        let r_disc = client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"server/discover","params":{}}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_disc.status().as_u16(), 200);
        let disc_json: Value = r_disc.json().await.unwrap();
        assert_eq!(disc_json["error"]["code"], -32601);

        let r_init = client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({
                "jsonrpc":"2.0",
                "id":2,
                "method":"initialize",
                "params":{"protocolVersion":"2025-11-25"}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_init.status().as_u16(), 200);
        let sess_id = r_init
            .headers()
            .get("mcp-session-id")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let init_json: Value = r_init.json().await.unwrap();
        assert_eq!(init_json["result"]["protocolVersion"], "2025-11-25");
        let instructions = init_json["result"]["instructions"]
            .as_str()
            .expect("initialize result must include routing instructions");
        assert!(instructions.contains("anticode-browser"));
        assert!(instructions.contains("browser_navigate"));
        assert!(instructions.contains("subagent"));

        let r_get = client
            .get(&url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Mcp-Session-Id", &sess_id)
            .send()
            .await
            .unwrap();
        assert_eq!(r_get.status().as_u16(), 405);

        let r_notif = client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Mcp-Session-Id", &sess_id)
            .json(&json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}))
            .send()
            .await
            .unwrap();
        assert_eq!(r_notif.status().as_u16(), 202);

        let r_list = client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Mcp-Session-Id", &sess_id)
            .json(&json!({"jsonrpc":"2.0","id":3,"method":"tools/list","params":{}}))
            .send()
            .await
            .unwrap();
        let list_json: Value = r_list.json().await.unwrap();
        assert_eq!(list_json["result"]["tools"].as_array().unwrap().len(), 13);

        // 5. Normal L0 call succeeds
        let r_ok = client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"browser_state","arguments":{"tabId":"tab-1"}}}))
            .send()
            .await
            .unwrap();
        let ok_json: Value = r_ok.json().await.unwrap();
        assert!(ok_json["result"]["isError"].is_null());

        // 6. Decision 1: HumanTakeover blocks even L0 browser_state with ERR_HUMAN_TAKEOVER
        lock.preempt_by_human("tab-1", "local-ui", Some("entering password".into()));
        let r_blocked = client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"browser_state","arguments":{"tabId":"tab-1"}}}))
            .send()
            .await
            .unwrap();
        let blocked_json: Value = r_blocked.json().await.unwrap();
        assert_eq!(blocked_json["result"]["isError"], true);
        assert!(
            blocked_json["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains(ERR_HUMAN_TAKEOVER)
        );

        // 7. Decision 1 bypass prevention: browser_tabs(action="new") is also blocked under HumanTakeover
        let r_new_tab = client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"browser_tabs","arguments":{"action":"new","url":"https://example.com"}}}))
            .send()
            .await
            .unwrap();
        let new_tab_json: Value = r_new_tab.json().await.unwrap();
        assert_eq!(new_tab_json["result"]["isError"], true);
        assert!(
            new_tab_json["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains(ERR_HUMAN_TAKEOVER)
        );

        let _ = srv.stop().await;
    }

    #[tokio::test]
    async fn allows_registered_forwarded_port_host_and_rejects_unregistered_or_external() {
        let lock = BrowserControlLock::new();
        let srv = BrowserMcpServer::new(Arc::new(MockExecutor { delay_ms: 0 }), lock);
        let (port, token) = srv.ensure_started().await.unwrap();

        let send_with_host = |host_hdr: String| {
            let tok = token.clone();
            async move {
                let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                let payload = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
                let raw = format!(
                    "POST /mcp HTTP/1.1\r\nHost: {host_hdr}\r\nAuthorization: Bearer {tok}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                stream.write_all(raw.as_bytes()).await.unwrap();
                let mut resp = Vec::new();
                stream.read_to_end(&mut resp).await.unwrap();
                String::from_utf8_lossy(&resp).into_owned()
            }
        };

        let tunnel_port = if port == 54321 { 54322 } else { 54321 };

        // Unregistered loopback port -> 403
        assert!(send_with_host(format!("127.0.0.1:{tunnel_port}")).await.starts_with("HTTP/1.1 403"));

        // Register WSL2/SSH forwarded port -> 127.0.0.1 & localhost allowed, external domain still 403
        srv.allow_forwarded_port(tunnel_port);
        assert!(send_with_host(format!("127.0.0.1:{tunnel_port}")).await.starts_with("HTTP/1.1 200"));
        assert!(send_with_host(format!("localhost:{tunnel_port}")).await.starts_with("HTTP/1.1 200"));
        assert!(send_with_host(format!("evil.example:{tunnel_port}")).await.starts_with("HTTP/1.1 403"));

        // Revoke forwarded port -> 403 again, while local port stays 200
        srv.revoke_forwarded_port(tunnel_port);
        assert!(send_with_host(format!("127.0.0.1:{tunnel_port}")).await.starts_with("HTTP/1.1 403"));
        assert!(send_with_host(format!("127.0.0.1:{port}")).await.starts_with("HTTP/1.1 200"));

        let _ = srv.stop().await;
    }

    #[tokio::test]
    async fn live_executor_rejects_forged_tab_id_instead_of_bypassing_takeover() {
        let tmp = std::env::temp_dir().join(format!("anticode-mcp-tabcheck-{}", Uuid::new_v4()));
        let process = ChromeProcessManager::new(tmp);
        let security = BrowserSecurityGuard::default();
        let refs = Arc::new(SnapshotRefStore::default());
        let executor = LiveMcpBrowserExecutor {
            process,
            native: None,
            engine_mode: Arc::new(StdRwLock::new(BrowserEngineMode::Chrome)),
            security,
            refs,
            ensure_browser: Arc::new(|| Box::pin(async { Ok(()) })),
            prefer_remote_chrome: None,
            on_ai_activity: None,
        };
        let err = executor
            .resolve_target_tab(Some("forged-nonexistent-tab"))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("forged-nonexistent-tab"));
    }

    #[test]
    fn should_reveal_browser_for_mcp_tool_classifies_all_13_tools() {
        // Reveal-worthy visual/navigation/interaction tools
        for tool in [
            "browser_navigate",
            "browser_click",
            "browser_type",
            "browser_scroll",
            "browser_screenshot",
        ] {
            assert!(
                should_reveal_browser_for_mcp_tool(tool, &json!({})),
                "expected shouldReveal=true for {tool}"
            );
        }
        assert!(should_reveal_browser_for_mcp_tool(
            "browser_tabs",
            &json!({ "action": "new", "url": "http://localhost:5173" })
        ));
        assert!(should_reveal_browser_for_mcp_tool(
            "browser_tabs",
            &json!({ "action": "select", "tabId": "nat-1" })
        ));

        // Silent read/inspect/wait/eval/close tools must NOT auto-reveal
        for tool in [
            "browser_state",
            "browser_console",
            "browser_network",
            "browser_dom_query",
            "browser_snapshot",
            "browser_wait",
            "browser_eval",
        ] {
            assert!(
                !should_reveal_browser_for_mcp_tool(tool, &json!({})),
                "expected shouldReveal=false for {tool}"
            );
        }
        assert!(!should_reveal_browser_for_mcp_tool(
            "browser_tabs",
            &json!({ "action": "close", "tabId": "nat-1" })
        ));
        assert!(!should_reveal_browser_for_mcp_tool("browser_tabs", &json!({})));
        assert!(!should_reveal_browser_for_mcp_tool("unknown_tool", &json!({})));

        // Verify JSON serialization contract matches frontend BrowserAiActivityEvent
        let payload = BrowserAiActivityEvent {
            tool: "browser_navigate".to_owned(),
            tab_id: "nat-abc".to_owned(),
            session_key: "local::/repo::c1".to_owned(),
            should_reveal: true,
        };
        let serialized = serde_json::to_value(&payload).unwrap();
        assert_eq!(
            serialized,
            json!({
                "tool": "browser_navigate",
                "tabId": "nat-abc",
                "sessionKey": "local::/repo::c1",
                "shouldReveal": true
            })
        );
    }

    #[tokio::test]
    async fn live_executor_emits_ai_activity_event_with_session_key_on_success() {
        let tmp = std::env::temp_dir().join(format!("anticode-mcp-act-{}", Uuid::new_v4()));
        let process = ChromeProcessManager::new(tmp.clone());
        process.set_active_session("local::/demo::cascade-7");

        let received = Arc::new(StdMutex::new(Vec::<BrowserAiActivityEvent>::new()));
        let received_clone = Arc::clone(&received);
        let executor = LiveMcpBrowserExecutor {
            process,
            native: None,
            engine_mode: Arc::new(StdRwLock::new(BrowserEngineMode::Chrome)),
            security: BrowserSecurityGuard::default(),
            refs: Arc::new(SnapshotRefStore::default()),
            ensure_browser: Arc::new(|| Box::pin(async { Ok(()) })),
            prefer_remote_chrome: None,
            on_ai_activity: Some(Arc::new(move |ev| {
                received_clone.lock().unwrap().push(ev);
            })),
        };

        // `browser_state` executes cleanly without needing a live Chrome binary and must emit
        // a non-revealing AI activity event scoped to the active session.
        let res = executor
            .execute_tool("tab-demo".to_owned(), "browser_state".to_owned(), json!({}))
            .await;
        assert!(res.is_ok());

        let events = received.lock().unwrap().clone();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].tool, "browser_state");
        assert_eq!(events[0].tab_id, "tab-demo");
        assert_eq!(events[0].session_key, "local::/demo::cascade-7");
        assert!(!events[0].should_reveal);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn live_executor_routes_to_chrome_when_remote_workspace_active_without_mutating_engine_mode()
    {
        let tmp = std::env::temp_dir().join(format!("anticode-mcp-remote-{}", Uuid::new_v4()));
        let process = ChromeProcessManager::new(tmp.clone());
        let engine_mode = Arc::new(StdRwLock::new(BrowserEngineMode::Native));
        let remote_active = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let remote_flag = Arc::clone(&remote_active);
        let ensure_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ensure_flag = Arc::clone(&ensure_called);

        let executor = LiveMcpBrowserExecutor {
            process,
            native: None,
            engine_mode: Arc::clone(&engine_mode),
            security: BrowserSecurityGuard::default(),
            refs: Arc::new(SnapshotRefStore::default()),
            ensure_browser: Arc::new(move || {
                let flag = Arc::clone(&ensure_flag);
                Box::pin(async move {
                    flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    bail!("chrome-path-hit")
                })
            }),
            prefer_remote_chrome: Some(Arc::new(move || {
                let flag = Arc::clone(&remote_flag);
                Box::pin(async move { flag.load(std::sync::atomic::Ordering::SeqCst) })
            })),
            on_ai_activity: None,
        };

        let err = executor.resolve_target_tab(None).await.unwrap_err();
        assert!(err.to_string().contains("chrome-path-hit"));
        assert!(ensure_called.load(std::sync::atomic::Ordering::SeqCst));
        // Local persisted engine mode must stay Native.
        assert_eq!(*engine_mode.read().unwrap(), BrowserEngineMode::Native);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
