//! Host-side built-in Browser subsystem facade (`BrowserManager`).
//!
//! Coordinates six decoupled submodules while preserving strict lazy-start semantics:
//! - `runtime`: Chrome for Testing download/mirror-race/resume/extraction & custom path support.
//! - `process`: Single-process multi-tab Chrome lifecycle, CDP pipe/loopback transport & ring buffers.
//! - `screencast`: Big-Endian 9B+24B binary media frames, drop-oldest slots & AIMD hub.
//! - `security`: L3 protocol/SSRF/DNS-rebinding blocker, redaction & Human-Always-Wins lock.
//! - `mcp_server`: Built-in Streamable HTTP MCP server (13 risk-tiered tools, 4 security gates).
//! - `tunnel`: Multi-environment `mcp_config.json` registration/leases, WSL2 NAT bridge & SSH tunnels.

pub mod mcp_server;
pub mod native_webview;
pub mod picker_script;
pub mod process;
pub mod runtime;
pub mod screencast;
pub mod security;
pub mod tunnel;

use crate::{
    mobile_link::{bridge::MobileScreenStreamHandle, pairing::now_epoch_ms},
    plugins::{BrowserObserveConsoleError, BrowserObserveSummary, BrowserObserveTab},
    remote::Remote,
    remote_workspace::{
        BlockedPortChecker, BoxFuture as RemoteBoxFuture, RemoteBinaryHandler,
        RemoteWorkspaceManager,
        protocol::{BinaryChannelKind, BinaryPacket},
    },
    ssh::{ResolvedTarget, SshStore},
};
use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, RwLock as StdRwLock,
        atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tauri::Emitter as _;
use tokio::{sync::Mutex, task::AbortHandle};

pub use mcp_server::{
    BROWSER_MCP_SERVER_INSTRUCTIONS, BrowserAiActivityEvent, BrowserMcpServer,
    LiveMcpBrowserExecutor, SnapshotRefStore, should_reveal_browser_for_mcp_tool,
};
pub use native_webview::{
    BrowserEngineMode, BrowserEngineStatus, NativeBounds, NativeWebviewManager, is_native_tab_id,
    native_engine_platform_label,
};
pub use process::{
    BrowserLifecycleState, BrowserTabInfo, ChromeProcessManager, ConsoleEntry,
    DEFAULT_BROWSER_SESSION_KEY, DevtoolsEvent, KeyDispatchInput, MouseDispatchInput,
    NetworkBodyResult, NetworkEntry, ProfileClearMode, ProfileClearResult, RawScreencastFrame,
    ViewportSpec, normalize_session_key,
};
pub use runtime::{
    BrowserInstallProgress, BrowserMirrorMode, BrowserRuntimeManager, BrowserRuntimeOptions,
    BrowserRuntimeSource, BrowserRuntimeStatus,
};
pub use screencast::{
    BrowserScreencastHub, IncomingCdpFrame, LatestFrameSlot, MediaCodec, MediaInputOp,
    StreamQualityPreset, SubscribedStreamInfo,
};
pub use security::{
    AI_LEASE_TTL_MS, BlockedLocalPorts, BrowserControlLock, BrowserControlState,
    BrowserControlStatusView, BrowserSecurityGuard, ERR_HUMAN_TAKEOVER, SystemDnsResolver,
    redact_headers, redact_secret_text, truncate_utf8,
};
pub use tunnel::{BrowserPortForwardResult, BrowserTunnelManager};

/// Frontend-aligned tab view (`src/types.ts` `BrowserTabInfo`).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabView {
    pub tab_id: String,
    pub target_id: String,
    pub title: String,
    pub url: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub viewport_width: u32,
    pub viewport_height: u32,
    pub dpr_x100: u16,
    pub mobile: bool,
    pub active: bool,
    pub ai_controlling: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserTabListView {
    pub tabs: Vec<BrowserTabView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_tab_id: Option<String>,
}

/// Frontend-aligned control state (`src/types.ts` `BrowserControlState`).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserControlStateView {
    pub tab_id: String,
    /// `"idle" | "ai_controlling" | "human_takeover"`
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cascade_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<u64>,
}

impl BrowserControlStateView {
    pub fn from_status_view(view: &BrowserControlStatusView) -> Self {
        match &view.control {
            BrowserControlState::Idle => Self {
                tab_id: view.tab_id.clone(),
                mode: "idle".to_owned(),
                owner_label: None,
                cascade_id: None,
                since_ms: None,
            },
            BrowserControlState::AiControlling {
                cascade_id,
                tool_name,
                since_ms,
                ..
            } => Self {
                tab_id: view.tab_id.clone(),
                mode: "ai_controlling".to_owned(),
                owner_label: Some(tool_name.clone()),
                cascade_id: Some(cascade_id.clone()),
                since_ms: Some(*since_ms),
            },
            BrowserControlState::HumanTakeover {
                owner_client_id,
                since_ms,
                ..
            } => Self {
                tab_id: view.tab_id.clone(),
                mode: "human_takeover".to_owned(),
                owner_label: Some(owner_client_id.clone()),
                cascade_id: None,
                since_ms: Some(*since_ms),
            },
        }
    }
}

/// Optional viewport specification passed by frontend `browser_tab_create`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabViewportInput {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub dpr: Option<f64>,
    #[serde(default)]
    pub mobile: Option<bool>,
}

impl TabViewportInput {
    pub fn into_spec(self) -> ViewportSpec {
        let dpr = self.dpr.unwrap_or(1.0);
        let dpr_x100 = (dpr.clamp(1.0, 2.0) * 100.0).round() as u16;
        ViewportSpec {
            width: self.width.clamp(320, 3840),
            height: self.height.clamp(240, 2160),
            dpr_x100,
            mobile: self.mobile.unwrap_or(false),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStreamSubscribeResult {
    pub stream_id: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserDevtoolsSubscribeResult {
    pub subscription_id: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserClipboardResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserNetworkBodyView {
    pub body: String,
    pub truncated: bool,
    pub base64_encoded: bool,
    pub total_bytes: usize,
}

pub fn parse_quality_preset(raw: Option<&str>) -> StreamQualityPreset {
    match raw
        .map(str::trim)
        .unwrap_or("auto")
        .to_ascii_lowercase()
        .as_str()
    {
        "local" | "high" => StreamQualityPreset::High,
        "remote" | "balanced" => StreamQualityPreset::Balanced,
        "lowbandwidth" | "low_bandwidth" | "low" => StreamQualityPreset::LowBandwidth,
        "mobile" => StreamQualityPreset::Mobile,
        _ => StreamQualityPreset::Auto,
    }
}

type RemoteEventBroadcaster = Arc<dyn Fn(String, Value) + Send + Sync>;

/// Top-level facade orchestrating Chrome runtime, process, screencast, security, MCP, and tunnels.
///
/// Strictly lazy at startup: creating `BrowserManager` spawns zero Chrome processes, binds zero
/// MCP ports, and touches zero `mcp_config.json` files.
pub struct BrowserManager {
    app: Arc<StdRwLock<Option<tauri::AppHandle>>>,
    remote_client_count: Arc<StdRwLock<Option<Arc<AtomicUsize>>>>,
    remote_event_broadcaster: Arc<StdRwLock<Option<RemoteEventBroadcaster>>>,
    ssh: SshStore,
    runtime: Arc<BrowserRuntimeManager>,
    process: ChromeProcessManager,
    native: Arc<NativeWebviewManager>,
    engine_mode: Arc<StdRwLock<BrowserEngineMode>>,
    active_session_key: StdRwLock<String>,
    screencast: Arc<BrowserScreencastHub>,
    security: BrowserSecurityGuard,
    blocked_ports: BlockedLocalPorts,
    control_lock: BrowserControlLock,
    refs: Arc<SnapshotRefStore>,
    mcp_server: Arc<BrowserMcpServer>,
    tunnel: Arc<BrowserTunnelManager>,
    fallback_ack_started: AtomicBool,
    chrome_tab_activity_started: AtomicBool,
    remote_stream_tasks: Mutex<HashMap<u32, AbortHandle>>,
    next_devtools_sub_id: AtomicU32,
    devtools_sub_tasks: Mutex<HashMap<u32, AbortHandle>>,
    tracked_cdp_port: Mutex<Option<u16>>,
    tracked_mcp_port: Mutex<Option<u16>>,
}

impl BrowserManager {
    pub fn new(config_dir: PathBuf, ssh: SshStore) -> Arc<Self> {
        let runtime = Arc::new(BrowserRuntimeManager::new());
        let profile_dir = runtime
            .default_profile_dir()
            .unwrap_or_else(|_| config_dir.join("browser").join("profiles").join("default"));
        let native_profile_dir = runtime
            .browser_root()
            .map(|r| r.join("profiles").join("native"))
            .unwrap_or_else(|_| config_dir.join("browser").join("profiles").join("native"));
        let blocked_ports = BlockedLocalPorts::new();
        let security = BrowserSecurityGuard::new(blocked_ports.clone());
        let process = ChromeProcessManager::with_security(profile_dir, security.clone());
        let screencast = Arc::new(BrowserScreencastHub::new());
        let control_lock = BrowserControlLock::new();
        let native = NativeWebviewManager::new(
            native_profile_dir,
            security.clone(),
            control_lock.clone(),
        );
        let engine_mode = Arc::new(StdRwLock::new(BrowserEngineMode::Native));
        let refs = Arc::new(SnapshotRefStore::default());
        let app_handle: Arc<StdRwLock<Option<tauri::AppHandle>>> = Arc::new(StdRwLock::new(None));
        let remote_client_count: Arc<StdRwLock<Option<Arc<AtomicUsize>>>> =
            Arc::new(StdRwLock::new(None));
        let remote_event_broadcaster: Arc<StdRwLock<Option<RemoteEventBroadcaster>>> =
            Arc::new(StdRwLock::new(None));

        // Wire CDP screencast frames directly into the drop-oldest multi-subscriber hub.
        {
            let proc_for_sink = process.clone();
            let hub_for_sink = Arc::clone(&screencast);
            let lock_for_sink = control_lock.clone();
            process.set_screencast_sink(Some(Arc::new(move |raw: RawScreencastFrame| {
                handle_raw_cdp_screencast_frame(
                    &proc_for_sink,
                    &hub_for_sink,
                    &lock_for_sink,
                    raw,
                );
            })));
        }

        // Build lazy MCP executor that starts Chrome on demand using current AppSettings.
        let ssh_for_exec = ssh.clone();
        let runtime_for_exec = Arc::clone(&runtime);
        let process_for_exec = process.clone();
        let blocked_for_exec = blocked_ports.clone();
        let ensure_browser: Arc<
            dyn Fn() -> mcp_server::BoxFuture<'static, Result<()>> + Send + Sync,
        > = Arc::new(move || {
            let ssh = ssh_for_exec.clone();
            let runtime = Arc::clone(&runtime_for_exec);
            let process = process_for_exec.clone();
            let blocked_ports = blocked_for_exec.clone();
            Box::pin(async move {
                let opts = load_runtime_options(&ssh).await;
                let (_, _, exe_opt) =
                    runtime.resolve_executable(opts.custom_executable_path.as_deref())?;
                let exe = exe_opt.context(
                    "内置浏览器内核尚未安装，请先在「浏览器」标签页点击一键下载或配置自定义内核路径。",
                )?;
                process.ensure_running(&exe).await?;
                if let Some(cdp_port) = process.cdp_debug_port().await {
                    blocked_ports.block_port(cdp_port);
                }
                Ok(())
            })
        });

        let app_for_activity = Arc::clone(&app_handle);
        let remote_count_for_activity = Arc::clone(&remote_client_count);
        let remote_broadcaster_for_activity = Arc::clone(&remote_event_broadcaster);
        let on_ai_activity: mcp_server::AiActivityCallback = Arc::new(move |ev| {
            if let Ok(guard) = app_for_activity.read()
                && let Some(app) = guard.as_ref()
            {
                let _ = app.emit("browser-ai-activity", &ev);
            }
            let has_remote_client = remote_count_for_activity
                .read()
                .ok()
                .and_then(|g| g.as_ref().map(|c| c.load(Ordering::SeqCst) > 0))
                .unwrap_or(false);
            if has_remote_client
                && let Ok(guard) = remote_broadcaster_for_activity.read()
                && let Some(broadcast) = guard.as_ref()
                && let Ok(payload) = serde_json::to_value(&ev)
            {
                broadcast("browser-ai-activity".to_owned(), payload);
            }
        });

        let remote_count_for_mcp = Arc::clone(&remote_client_count);
        let ssh_for_remote_check = ssh.clone();
        let runtime_for_remote_check = Arc::clone(&runtime);
        let prefer_remote_chrome: Arc<
            dyn Fn() -> mcp_server::BoxFuture<'static, bool> + Send + Sync,
        > = Arc::new(move || {
            let count_lock = Arc::clone(&remote_count_for_mcp);
            let ssh = ssh_for_remote_check.clone();
            let runtime = Arc::clone(&runtime_for_remote_check);
            Box::pin(async move {
                let has_remote_client = count_lock
                    .read()
                    .ok()
                    .and_then(|g| g.as_ref().map(|c| c.load(Ordering::SeqCst) > 0))
                    .unwrap_or(false);
                if !has_remote_client {
                    return false;
                }
                let opts = load_runtime_options(&ssh).await;
                runtime
                    .resolve_executable(opts.custom_executable_path.as_deref())
                    .ok()
                    .and_then(|(_, _, exe)| exe)
                    .is_some()
            })
        });

        let executor = Arc::new(LiveMcpBrowserExecutor {
            process: process.clone(),
            native: Some(Arc::clone(&native)),
            engine_mode: Arc::clone(&engine_mode),
            security: security.clone(),
            refs: Arc::clone(&refs),
            ensure_browser,
            prefer_remote_chrome: Some(prefer_remote_chrome),
            on_ai_activity: Some(on_ai_activity),
        });
        let mcp_server = Arc::new(BrowserMcpServer::new(executor, control_lock.clone()));
        let mcp_for_tunnel = Arc::clone(&mcp_server);
        let tunnel = Arc::new(BrowserTunnelManager::with_forwarded_port_hook(
            config_dir,
            Arc::new(move |port, allow| {
                if allow {
                    mcp_for_tunnel.allow_forwarded_port(port);
                } else {
                    mcp_for_tunnel.revoke_forwarded_port(port);
                }
            }),
        ));

        Arc::new(Self {
            app: app_handle,
            remote_client_count,
            remote_event_broadcaster,
            ssh,
            runtime,
            process,
            native,
            engine_mode,
            active_session_key: StdRwLock::new(DEFAULT_BROWSER_SESSION_KEY.to_owned()),
            screencast,
            security,
            blocked_ports,
            control_lock,
            refs,
            mcp_server,
            tunnel,
            fallback_ack_started: AtomicBool::new(false),
            chrome_tab_activity_started: AtomicBool::new(false),
            remote_stream_tasks: Mutex::new(HashMap::new()),
            next_devtools_sub_id: AtomicU32::new(1),
            devtools_sub_tasks: Mutex::new(HashMap::new()),
            tracked_cdp_port: Mutex::new(None),
            tracked_mcp_port: Mutex::new(None),
        })
    }

    pub fn attach_app_handle(&self, app: tauri::AppHandle) {
        if let Ok(mut g) = self.app.write() {
            *g = Some(app.clone());
        }
        self.native.attach_app_handle(app);
        self.ensure_chrome_tab_activity_forwarder();
    }

    fn emit_chrome_tab_activity_payload(&self, payload: Value) {
        if let Ok(guard) = self.app.read()
            && let Some(app) = guard.as_ref()
        {
            let _ = app.emit("browser-chrome-tab-activity", &payload);
        }
        let has_remote_client = self
            .remote_client_count
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|c| c.load(Ordering::SeqCst) > 0))
            .unwrap_or(false);
        if has_remote_client
            && let Ok(guard) = self.remote_event_broadcaster.read()
            && let Some(broadcast) = guard.as_ref()
        {
            broadcast("browser-chrome-tab-activity".to_owned(), payload);
        }
    }

    /// Forwards Chrome tab create/update/close lifecycle events to the local host window and any
    /// connected Remote Workspace desktop so an idle/empty Chrome tab view refreshes live whenever
    /// the other side opens, switches, or closes a tab.
    fn ensure_chrome_tab_activity_forwarder(&self) {
        if self.chrome_tab_activity_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut rx = self.process.subscribe_devtools();
        let app_ref = Arc::clone(&self.app);
        let remote_count_ref = Arc::clone(&self.remote_client_count);
        let remote_broadcaster_ref = Arc::clone(&self.remote_event_broadcaster);
        tauri::async_runtime::spawn(async move {
            loop {
                let payload = match rx.recv().await {
                    Ok(ev) => match format_chrome_tab_activity_event(&ev) {
                        Some(p) => p,
                        None => continue,
                    },
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        json!({ "action": "sync" })
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                if let Ok(guard) = app_ref.read()
                    && let Some(app) = guard.as_ref()
                {
                    let _ = app.emit("browser-chrome-tab-activity", &payload);
                }
                let has_remote_client = remote_count_ref
                    .read()
                    .ok()
                    .and_then(|g| g.as_ref().map(|c| c.load(Ordering::SeqCst) > 0))
                    .unwrap_or(false);
                if has_remote_client
                    && let Ok(guard) = remote_broadcaster_ref.read()
                    && let Some(broadcast) = guard.as_ref()
                {
                    broadcast("browser-chrome-tab-activity".to_owned(), payload);
                }
            }
        });
    }

    /// Connects host-side Remote Workspace client presence and event broadcasting so AI MCP
    /// calls automatically route to headless Chrome (and reveal the Browser tab on connected
    /// remote desktops) while a Remote Workspace client is online, without mutating local settings.
    pub fn attach_remote_workspace_hooks(
        &self,
        client_count: Arc<AtomicUsize>,
        broadcaster: RemoteEventBroadcaster,
    ) {
        if let Ok(mut g) = self.remote_client_count.write() {
            *g = Some(client_count);
        }
        if let Ok(mut g) = self.remote_event_broadcaster.write() {
            *g = Some(broadcaster);
        }
    }

    pub fn native_manager(&self) -> &Arc<NativeWebviewManager> {
        &self.native
    }

    pub fn engine_mode(&self) -> BrowserEngineMode {
        *self.engine_mode.read().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_engine_mode(&self, mode: BrowserEngineMode) -> BrowserEngineMode {
        {
            let mut g = self.engine_mode.write().unwrap_or_else(|e| e.into_inner());
            *g = mode;
        }
        if mode == BrowserEngineMode::Chrome {
            self.native.set_visible(false);
        }
        mode
    }

    pub async fn engine_status(&self) -> BrowserEngineStatus {
        BrowserEngineStatus {
            mode: self.engine_mode(),
            native_supported: self.native.is_supported(),
            native_engine_label: native_engine_platform_label().to_owned(),
            chrome_installed: self.is_chrome_runtime_available().await,
        }
    }

    pub fn emit_engine_changed(&self, status: &BrowserEngineStatus) {
        if let Ok(guard) = self.app.read()
            && let Some(app) = guard.as_ref()
        {
            let _ = app.emit(
                "browser-engine-changed",
                json!({
                    "mode": status.mode.as_str(),
                    "status": status,
                }),
            );
        }
    }

    pub fn native_sync_bounds(&self, bounds: NativeBounds, visible: bool) {
        let should_show = visible && self.engine_mode() == BrowserEngineMode::Native;
        self.native.sync_bounds(bounds, should_show);
    }

    pub fn native_open_devtools(&self, tab_id: Option<&str>) -> Result<()> {
        self.native.open_devtools(tab_id)
    }

    pub fn browser_root_dir(&self) -> Option<PathBuf> {
        self.runtime.browser_root().ok()
    }

    pub fn security_guard(&self) -> &BrowserSecurityGuard {
        &self.security
    }

    pub fn control_lock(&self) -> &BrowserControlLock {
        &self.control_lock
    }

    pub fn screencast_hub(&self) -> &Arc<BrowserScreencastHub> {
        &self.screencast
    }

    pub fn process_manager(&self) -> &ChromeProcessManager {
        &self.process
    }

    pub fn blocked_port_checker(&self) -> BlockedPortChecker {
        let ports = self.blocked_ports.clone();
        Arc::new(move |port: u16| ports.is_blocked(port))
    }

    pub fn block_local_port(&self, port: u16) {
        self.blocked_ports.block_port(port);
    }

    pub fn unblock_local_port(&self, port: u16) {
        self.blocked_ports.unblock_port(port);
    }

    /// Cleans up stale local MCP leases left by a previous abrupt exit.
    pub async fn reap_stale_local_leases(&self) {
        self.tunnel.reap_stale_local_leases().await;
    }

    // -----------------------------------------------------------------------
    // Runtime & Profile Management
    // -----------------------------------------------------------------------

    pub async fn runtime_options(&self) -> BrowserRuntimeOptions {
        load_runtime_options(&self.ssh).await
    }

    pub async fn runtime_status(&self) -> Result<BrowserRuntimeStatus> {
        let opts = self.runtime_options().await;
        self.runtime.status(&opts).await
    }

    pub async fn runtime_install(
        &self,
        mirror_mode: Option<String>,
        on_progress: impl Fn(BrowserInstallProgress) + Send + Sync + 'static,
    ) -> Result<BrowserRuntimeStatus> {
        let mut opts = self.runtime_options().await;
        if let Some(raw_mode) = mirror_mode.as_deref() {
            opts.mirror_mode = BrowserMirrorMode::from_str_lossy(raw_mode);
        }
        self.runtime.install_managed(None, &opts, on_progress).await
    }

    pub fn runtime_cancel_install(&self) -> bool {
        self.runtime.cancel_install()
    }

    pub async fn runtime_set_custom_path(
        &self,
        path: Option<String>,
    ) -> Result<BrowserRuntimeStatus> {
        let validated = BrowserRuntimeManager::validate_custom_executable_path(path.as_deref())?;
        let mut settings = self.ssh.get_settings().await?;
        settings.browser_custom_executable_path = validated.unwrap_or_default();
        self.ssh.save_settings(settings).await?;
        self.runtime_status().await
    }

    pub async fn profile_clear(&self, mode: &str) -> Result<ProfileClearResult> {
        let parsed = ProfileClearMode::from_str_strict(mode)?;
        let native_res = self.native.clear_browsing_data(parsed).await.ok();
        let mut res = self.process.clear_profile(parsed).await?;
        if let Some(nat) = native_res {
            res.cleared_bytes = res.cleared_bytes.saturating_add(nat.cleared_bytes);
            res.remaining_bytes = res.remaining_bytes.saturating_add(nat.remaining_bytes);
        }
        self.clear_tracked_cdp_port().await;
        Ok(res)
    }

    /// Ensures Chrome is running using the active managed or custom runtime.
    pub async fn ensure_browser_running(&self) -> Result<()> {
        let opts = self.runtime_options().await;
        let (_, _, exe_opt) = self
            .runtime
            .resolve_executable(opts.custom_executable_path.as_deref())?;
        let exe = exe_opt.context(
            "内置浏览器内核尚未安装，请先点击「一键下载内核」或在设置中配置「自定义内核路径」。",
        )?;
        self.process.ensure_running(&exe).await?;
        if let Some(cdp_port) = self.process.cdp_debug_port().await {
            self.blocked_ports.block_port(cdp_port);
            *self.tracked_cdp_port.lock().await = Some(cdp_port);
        }
        Ok(())
    }

    async fn clear_tracked_cdp_port(&self) {
        if let Some(old_port) = self.tracked_cdp_port.lock().await.take() {
            self.blocked_ports.unblock_port(old_port);
        }
    }

    // -----------------------------------------------------------------------
    // MCP Server & Multi-Environment Tunnel Registration
    // -----------------------------------------------------------------------

    /// Returns `true` when either a managed/custom Chrome executable is installed.
    pub async fn is_chrome_runtime_available(&self) -> bool {
        let opts = self.runtime_options().await;
        self.runtime
            .resolve_executable(opts.custom_executable_path.as_deref())
            .ok()
            .and_then(|(_, _, exe)| exe)
            .is_some()
    }

    /// Returns `true` when either the OS-native child WebView engine is supported or a Chrome
    /// runtime is installed.
    pub async fn is_runtime_available(&self) -> bool {
        if self.engine_mode() == BrowserEngineMode::Native && self.native.is_supported() {
            return true;
        }
        self.is_chrome_runtime_available().await
    }

    /// Starts the built-in loopback HTTP MCP server on demand (no-op if already started).
    pub async fn ensure_mcp_started(&self) -> Result<(u16, String)> {
        let (port, token) = self.mcp_server.ensure_started().await?;
        self.blocked_ports.block_port(port);
        *self.tracked_mcp_port.lock().await = Some(port);
        Ok((port, token))
    }

    /// Lazily registers the built-in browser HTTP MCP into a connected host ONLY if a browser
    /// runtime is installed (strictly zero ports / zero config writes when unused).
    pub async fn maybe_register_mcp_for_host(
        &self,
        target: &ResolvedTarget,
        remote: &Remote,
    ) -> Result<bool> {
        if !self.is_runtime_available().await {
            return Ok(false);
        }
        let (port, token) = self.ensure_mcp_started().await?;
        self.tunnel
            .register_mcp_for_host(target, remote, port, &token)
            .await?;
        Ok(true)
    }

    /// Re-registers the built-in browser HTTP MCP into a freshly restarted/switched host LS
    /// without tearing down unrelated user SSH forward tunnels.
    pub async fn reregister_mcp_for_host(
        &self,
        target: &ResolvedTarget,
        remote: &Remote,
    ) -> Result<bool> {
        self.tunnel
            .unregister_mcp_for_host(&target.host.alias, None)
            .await;
        self.maybe_register_mcp_for_host(target, remote).await
    }

    /// Synchronizes the managed `anticode-reply-suggestions` LS rule plugin for `target`.
    pub async fn sync_reply_suggestions_for_host(
        &self,
        target: &ResolvedTarget,
        data_dir: &str,
        enabled: bool,
    ) -> Result<()> {
        self.tunnel
            .sync_reply_suggestions_for_host(target, data_dir, enabled)
            .await
    }

    /// Unregisters MCP binding, releases reply-suggestions lease, and tears down any SSH forward tunnels for a disconnecting host.
    pub async fn cleanup_host(&self, host_alias: &str, remote: Option<&Remote>) {
        self.tunnel.unregister_mcp_for_host(host_alias, remote).await;
        self.tunnel
            .cleanup_reply_suggestions_for_host(host_alias)
            .await;
        self.tunnel.stop_host_ssh_forwards(host_alias).await;
    }

    pub async fn open_ssh_forward(
        &self,
        host_alias: &str,
        remote: &Remote,
        remote_port: u16,
    ) -> Result<BrowserPortForwardResult> {
        self.tunnel
            .open_ssh_forward(host_alias, remote, remote_port)
            .await
    }

    pub async fn stop_ssh_forward(&self, host_alias: &str, remote_port: u16) -> bool {
        self.tunnel.stop_ssh_forward(host_alias, remote_port).await
    }

    // -----------------------------------------------------------------------
    // Tabs & Navigation
    // -----------------------------------------------------------------------

    fn build_tab_view(&self, info: BrowserTabInfo, active_id: Option<&str>) -> BrowserTabView {
        let active = active_id == Some(info.tab_id.as_str());
        let ai_controlling = self.control_lock.is_ai_controlling(&info.tab_id);
        BrowserTabView {
            tab_id: info.tab_id,
            target_id: info.target_id,
            title: info.title,
            url: info.url,
            loading: info.loading,
            can_go_back: info.can_go_back,
            can_go_forward: info.can_go_forward,
            viewport_width: info.viewport_width,
            viewport_height: info.viewport_height,
            dpr_x100: info.dpr_x100,
            mobile: info.mobile,
            active,
            ai_controlling,
            session_key: info.session_key,
        }
    }

    pub fn active_session_key(&self) -> String {
        self.active_session_key
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn tab_session_key(&self, tab_id: &str) -> Option<String> {
        if is_native_tab_id(tab_id) {
            self.native.tab_session_key(tab_id)
        } else {
            self.process.tab_session_key(tab_id)
        }
    }

    /// Switches the active chat session across both engines (hiding/restoring native child
    /// WebViews immediately) and returns the active engine's tab list for that session.
    pub fn set_active_session(&self, session_key: &str) -> BrowserTabListView {
        let key = normalize_session_key(Some(session_key));
        {
            let mut g = self
                .active_session_key
                .write()
                .unwrap_or_else(|e| e.into_inner());
            *g = key.clone();
        }
        let _ = self.native.set_active_session(&key);
        let _ = self.process.set_active_session(&key);
        self.list_tabs_for_session(Some(&key))
    }

    pub fn set_active_session_for_engine(
        &self,
        engine: BrowserEngineMode,
        session_key: &str,
    ) -> BrowserTabListView {
        let key = normalize_session_key(Some(session_key));
        if engine == BrowserEngineMode::Native {
            {
                let mut g = self
                    .active_session_key
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                *g = key.clone();
            }
            let _ = self.native.set_active_session(&key);
            let _ = self.process.set_active_session(&key);
        } else {
            let _ = self.process.set_active_session(&key);
            if self.engine_mode() == BrowserEngineMode::Chrome {
                let mut g = self
                    .active_session_key
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                *g = key.clone();
            }
        }
        self.list_tabs_for_engine(engine, Some(&key))
    }

    /// Migrates tabs and remembered active tab ownership from a temporary draft session key
    /// to a promoted real `cascadeId` session key across both engines.
    pub fn migrate_session(&self, from_key: &str, to_key: &str) -> BrowserTabListView {
        self.migrate_session_for_engine(self.engine_mode(), from_key, to_key)
    }

    pub fn migrate_session_for_engine(
        &self,
        engine: BrowserEngineMode,
        from_key: &str,
        to_key: &str,
    ) -> BrowserTabListView {
        let from = normalize_session_key(Some(from_key));
        let to = normalize_session_key(Some(to_key));
        {
            let mut g = self
                .active_session_key
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if *g == from {
                *g = to.clone();
            }
        }
        let _ = self.native.migrate_session(&from, &to);
        let _ = self.process.migrate_session(&from, &to);
        self.list_tabs_for_engine(engine, Some(&to))
    }

    /// Returns currently open tabs for a specific engine and session without waking Chrome.
    pub fn list_tabs_for_engine(
        &self,
        engine: BrowserEngineMode,
        session_key: Option<&str>,
    ) -> BrowserTabListView {
        let requested = session_key.map(|s| normalize_session_key(Some(s)));
        if engine == BrowserEngineMode::Native && self.native.is_supported() {
            let target_session = requested.unwrap_or_else(|| self.native.active_session_key());
            let active_id = self.native.active_tab_id_for_session(&target_session);
            let tabs = self
                .native
                .list_tabs_for_session(Some(&target_session))
                .into_iter()
                .map(|info| self.build_tab_view(info, active_id.as_deref()))
                .collect();
            return BrowserTabListView {
                tabs,
                active_tab_id: active_id,
            };
        }
        let target_session = requested.unwrap_or_else(|| self.process.active_session_key());
        let active_id = self.process.active_tab_id_for_session(&target_session);
        let tabs = self
            .process
            .list_tabs_for_session(Some(&target_session))
            .into_iter()
            .map(|info| self.build_tab_view(info, active_id.as_deref()))
            .collect();
        BrowserTabListView {
            tabs,
            active_tab_id: active_id,
        }
    }

    /// Returns currently open tabs for the active browser engine in the requested (or active) session.
    pub fn list_tabs_for_session(&self, session_key: Option<&str>) -> BrowserTabListView {
        self.list_tabs_for_engine(self.engine_mode(), session_key)
    }

    /// Returns currently open tabs for the active browser engine without waking Chrome.
    pub fn list_tabs(&self) -> BrowserTabListView {
        self.list_tabs_for_session(None)
    }

    pub async fn create_tab_for_engine(
        &self,
        engine: BrowserEngineMode,
        url: Option<String>,
        viewport: Option<TabViewportInput>,
        session_key: Option<String>,
    ) -> Result<BrowserTabView> {
        let target_url = url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("about:blank");
        let resolved_session = session_key.as_deref().map(|s| normalize_session_key(Some(s)));

        if engine == BrowserEngineMode::Native && self.native.is_supported() {
            let info = self
                .native
                .create_tab_for_session(Some(target_url), resolved_session.as_deref())
                .await?;
            let active_id = info
                .session_key
                .as_deref()
                .and_then(|sk| self.native.active_tab_id_for_session(sk))
                .or_else(|| self.native.active_tab_id());
            return Ok(self.build_tab_view(info, active_id.as_deref()));
        }

        let validated = self
            .security
            .validate_navigation_url_with_dns(target_url, &SystemDnsResolver)
            .await
            .map_err(|reason| anyhow!("{reason}"))?;

        self.ensure_browser_running().await?;
        let vp = viewport.map(TabViewportInput::into_spec);
        let info = self
            .process
            .create_tab_for_session(Some(validated.as_str()), vp, resolved_session.as_deref())
            .await?;
        let active_id = info
            .session_key
            .as_deref()
            .and_then(|sk| self.process.active_tab_id_for_session(sk))
            .or_else(|| self.process.active_tab_id());
        Ok(self.build_tab_view(info, active_id.as_deref()))
    }

    pub async fn create_tab_for_session(
        &self,
        url: Option<String>,
        viewport: Option<TabViewportInput>,
        session_key: Option<String>,
    ) -> Result<BrowserTabView> {
        self.create_tab_for_engine(self.engine_mode(), url, viewport, session_key)
            .await
    }

    pub async fn create_tab(
        &self,
        url: Option<String>,
        viewport: Option<TabViewportInput>,
    ) -> Result<BrowserTabView> {
        self.create_tab_for_session(url, viewport, None).await
    }

    pub async fn activate_tab(&self, tab_id: &str) -> Result<BrowserTabView> {
        self.disable_all_element_pickers(None).await;
        if is_native_tab_id(tab_id) {
            let info = self.native.activate_tab(tab_id).await?;
            let active_id = info
                .session_key
                .as_deref()
                .and_then(|sk| self.native.active_tab_id_for_session(sk))
                .or_else(|| self.native.active_tab_id());
            return Ok(self.build_tab_view(info, active_id.as_deref()));
        }
        let info = self.process.activate_tab(tab_id).await?;
        let active_id = info
            .session_key
            .as_deref()
            .and_then(|sk| self.process.active_tab_id_for_session(sk))
            .or_else(|| self.process.active_tab_id());
        self.emit_chrome_tab_activity_payload(json!({
            "action": "activated",
            "tabId": info.tab_id,
            "sessionKey": info.session_key,
        }));
        Ok(self.build_tab_view(info, active_id.as_deref()))
    }

    pub async fn close_tab(&self, tab_id: &str) -> Result<()> {
        if self.is_element_picker_active(tab_id) {
            let _ = self.set_element_picker(tab_id, false).await;
        }
        self.control_lock.remove_tab(tab_id);
        self.refs.clear_tab(tab_id);
        if is_native_tab_id(tab_id) {
            return self.native.close_tab(tab_id).await;
        }
        self.process.close_tab(tab_id).await
    }

    pub async fn navigate_tab(
        &self,
        tab_id: &str,
        action: &str,
        url: Option<String>,
        owner_client_id: &str,
    ) -> Result<BrowserTabView> {
        self.control_lock
            .auto_preempt_if_ai_controlling(tab_id, owner_client_id);

        if is_native_tab_id(tab_id) {
            let info = self
                .native
                .navigate_tab(tab_id, action, url.as_deref())
                .await?;
            let active_id = self.native.active_tab_id();
            return Ok(self.build_tab_view(info, active_id.as_deref()));
        }

        let action_norm = action.trim().to_ascii_lowercase();
        if action_norm == "goto" || action_norm.is_empty() {
            let raw_url = url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .context("缺少目标网址。")?;
            let validated = self
                .security
                .validate_navigation_url_with_dns(raw_url, &SystemDnsResolver)
                .await
                .map_err(|reason| anyhow!("{reason}"))?;
            let info = self
                .process
                .navigate_tab(tab_id, "goto", Some(validated.as_str()))
                .await?;
            let active_id = self.process.active_tab_id();
            return Ok(self.build_tab_view(info, active_id.as_deref()));
        }

        if action_norm == "hardreload" || action_norm == "hard_reload" {
            self.process
                .send_tab_cdp(tab_id, "Page.reload", json!({ "ignoreCache": true }))
                .await?;
            let info = self
                .process
                .get_tab_info(tab_id)
                .with_context(|| format!("找不到浏览器标签页：{tab_id}"))?;
            let active_id = self.process.active_tab_id();
            return Ok(self.build_tab_view(info, active_id.as_deref()));
        }

        let info = self
            .process
            .navigate_tab(tab_id, &action_norm, url.as_deref())
            .await?;
        let active_id = self.process.active_tab_id();
        Ok(self.build_tab_view(info, active_id.as_deref()))
    }

    pub async fn resize_tab(
        &self,
        tab_id: &str,
        width: u32,
        height: u32,
        dpr: f64,
        mobile: bool,
    ) -> Result<BrowserTabView> {
        if is_native_tab_id(tab_id) {
            let info = self
                .native
                .get_tab_info(tab_id)
                .with_context(|| format!("找不到原生浏览器标签页：{tab_id}"))?;
            let active_id = self.native.active_tab_id();
            return Ok(self.build_tab_view(info, active_id.as_deref()));
        }
        let dpr_x100 = (dpr.clamp(1.0, 2.0) * 100.0).round() as u16;
        let info = self
            .process
            .resize_tab(
                tab_id,
                ViewportSpec {
                    width,
                    height,
                    dpr_x100,
                    mobile,
                },
            )
            .await?;
        let active_id = self.process.active_tab_id();
        Ok(self.build_tab_view(info, active_id.as_deref()))
    }

    // -----------------------------------------------------------------------
    // Screencast Streaming (Local Tauri Channel + Remote WSS + Mobile QUIC)
    // -----------------------------------------------------------------------

    fn ensure_fallback_ack_loop(self: &Arc<Self>) {
        if self.fallback_ack_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(150)).await;
                let expired = mgr.screencast.poll_fallback_acks(now_epoch_ms());
                for (tab_id, cdp_sid) in expired {
                    let _ = mgr.process.ack_screencast_frame(&tab_id, cdp_sid).await;
                }
            }
        });
    }

    async fn start_or_refresh_tab_screencast(&self, tab_id: &str) -> Result<()> {
        let params = self.screencast.effective_params_for_tab(tab_id);
        let tab = self
            .process
            .get_tab_info(tab_id)
            .with_context(|| format!("找不到浏览器标签页：{tab_id}"))?;
        let max_w = (params.max_width as u32).max(320);
        let scaled_h = if tab.viewport_width > 0 {
            ((tab.viewport_height as u64 * max_w as u64) / tab.viewport_width as u64)
                .clamp(240, 1600) as u32
        } else {
            1200
        };
        self.process
            .start_screencast(
                tab_id,
                "jpeg",
                params.jpeg_quality,
                max_w,
                scaled_h,
                params.every_nth_frame as u32,
            )
            .await
    }

    pub async fn subscribe_local_stream(
        self: &Arc<Self>,
        tab_id: &str,
        quality_preset: Option<&str>,
    ) -> Result<(SubscribedStreamInfo, Arc<LatestFrameSlot>)> {
        self.ensure_fallback_ack_loop();
        self.process.set_ui_visible(true);
        let preset = parse_quality_preset(quality_preset);
        let (info, slot) = self.screencast.subscribe(tab_id, preset);
        if let Err(err) = self.start_or_refresh_tab_screencast(tab_id).await {
            self.screencast.unsubscribe(info.stream_id);
            return Err(err);
        }
        Ok((info, slot))
    }

    /// Remote Workspace host-side binary media subscription: pumps `LatestFrameSlot` directly
    /// over WSS `BinaryChannelKind::MediaFrame` frames (never touches JSON `control_rx`).
    pub async fn subscribe_remote_stream(
        self: &Arc<Self>,
        tab_id: &str,
        quality_preset: Option<&str>,
        remote_ws: Arc<RemoteWorkspaceManager>,
    ) -> Result<SubscribedStreamInfo> {
        let (info, slot) = self.subscribe_local_stream(tab_id, quality_preset).await?;
        let stream_id = info.stream_id;
        let mgr = Arc::clone(self);
        let handle = tokio::spawn(async move {
            while let Some(pkt) = slot.take_next().await {
                if remote_ws.broadcast_media_frame(pkt).await == 0 {
                    break;
                }
            }
            mgr.unsubscribe_stream(stream_id).await;
        });
        self.remote_stream_tasks
            .lock()
            .await
            .insert(stream_id, handle.abort_handle());
        Ok(info)
    }

    pub async fn unsubscribe_stream(&self, stream_id: u32) {
        if let Some(abort) = self.remote_stream_tasks.lock().await.remove(&stream_id) {
            abort.abort();
        }
        if let Some(tab_id) = self.screencast.unsubscribe(stream_id)
            && self.screencast.subscriber_count_for_tab(&tab_id) == 0
        {
            let _ = self.process.stop_screencast(&tab_id).await;
            self.process.set_ui_visible(false);
        }
    }

    // -----------------------------------------------------------------------
    // Binary & Structured Human Input (with Human-Always-Wins Auto-Preemption)
    // -----------------------------------------------------------------------

    pub async fn handle_binary_input_packet(
        &self,
        owner_client_id: &str,
        pkt: BinaryPacket,
    ) -> Result<()> {
        if pkt.kind != BinaryChannelKind::MediaInput {
            bail!(
                "Browser binary input only accepts MediaInput packets (got {:?})",
                pkt.kind
            );
        }
        let op = MediaInputOp::decode(&pkt.payload)?;
        match op {
            MediaInputOp::FrameAck {
                ack_frame_seq,
                cdp_session_id,
                ..
            } => {
                if let Some((tab_id, ack_sid)) = self.screencast.handle_frame_ack(
                    pkt.stream_id,
                    ack_frame_seq,
                    cdp_session_id,
                    now_epoch_ms(),
                ) {
                    let _ = self.process.ack_screencast_frame(&tab_id, ack_sid).await;
                }
            }
            MediaInputOp::PointerMove {
                buttons,
                modifiers,
                x,
                y,
            } => {
                let Some(tab_id) = self.screencast.resolve_stream_tab(pkt.stream_id) else {
                    return Ok(());
                };
                if buttons != 0 {
                    self.control_lock
                        .auto_preempt_if_ai_controlling(&tab_id, owner_client_id);
                }
                let button = primary_button_from_mask(buttons);
                let _ = self
                    .process
                    .dispatch_mouse(
                        &tab_id,
                        MouseDispatchInput {
                            event_type: "mouseMoved".to_owned(),
                            x: f64::from(x),
                            y: f64::from(y),
                            button: button.to_owned(),
                            click_count: 0,
                            modifiers: i32::from(modifiers),
                        },
                    )
                    .await;
            }
            MediaInputOp::Wheel {
                modifiers,
                x,
                y,
                delta_x,
                delta_y,
            } => {
                let Some(tab_id) = self.screencast.resolve_stream_tab(pkt.stream_id) else {
                    return Ok(());
                };
                self.control_lock
                    .auto_preempt_if_ai_controlling(&tab_id, owner_client_id);
                let _ = self
                    .process
                    .dispatch_wheel(
                        &tab_id,
                        f64::from(x),
                        f64::from(y),
                        f64::from(delta_x),
                        f64::from(delta_y),
                        i32::from(modifiers),
                    )
                    .await;
            }
        }
        Ok(())
    }

    pub async fn handle_local_binary_input(&self, raw_bytes: &[u8]) -> Result<()> {
        let pkt = BinaryPacket::decode(raw_bytes)?;
        self.handle_binary_input_packet("local-desktop", pkt).await
    }

    pub async fn dispatch_mouse_input(
        &self,
        tab_id: &str,
        owner_client_id: &str,
        input: MouseDispatchInput,
    ) -> Result<()> {
        if input.event_type != "mouseMoved" && !self.is_element_picker_active(tab_id) {
            self.control_lock
                .auto_preempt_if_ai_controlling(tab_id, owner_client_id);
        }
        self.process.dispatch_mouse(tab_id, input).await
    }

    pub async fn dispatch_key_input(
        &self,
        tab_id: &str,
        owner_client_id: &str,
        input: KeyDispatchInput,
    ) -> Result<()> {
        if !self.is_element_picker_active(tab_id) {
            self.control_lock
                .auto_preempt_if_ai_controlling(tab_id, owner_client_id);
        }
        self.process.dispatch_key(tab_id, input).await
    }

    pub async fn insert_ime_text(
        &self,
        tab_id: &str,
        owner_client_id: &str,
        text: &str,
    ) -> Result<()> {
        self.control_lock
            .auto_preempt_if_ai_controlling(tab_id, owner_client_id);
        self.process.insert_text(tab_id, text).await
    }

    pub async fn clipboard_action(
        &self,
        tab_id: &str,
        owner_client_id: &str,
        op: &str,
        text: Option<&str>,
    ) -> Result<BrowserClipboardResult> {
        if op.eq_ignore_ascii_case("paste") || op.eq_ignore_ascii_case("cut") {
            self.control_lock
                .auto_preempt_if_ai_controlling(tab_id, owner_client_id);
        }
        let selected = self.process.clipboard_action(tab_id, op, text).await?;
        Ok(BrowserClipboardResult { text: selected })
    }

    // -----------------------------------------------------------------------
    // Control Lock & DevTools
    // -----------------------------------------------------------------------

    pub fn control_takeover(
        &self,
        tab_id: &str,
        owner_client_id: &str,
        reason: Option<String>,
    ) -> BrowserControlStateView {
        let view = self
            .control_lock
            .preempt_by_human(tab_id, owner_client_id, reason);
        BrowserControlStateView::from_status_view(&view)
    }

    pub fn control_release(&self, tab_id: &str) -> BrowserControlStateView {
        let view = self.control_lock.release_human_takeover(tab_id);
        BrowserControlStateView::from_status_view(&view)
    }

    pub fn control_status(&self, tab_id: &str) -> BrowserControlStateView {
        let view = self.control_lock.status(tab_id);
        BrowserControlStateView::from_status_view(&view)
    }

    /// Collects all open tab IDs (both Native WebView and Chrome) belonging to `session_key`.
    pub fn collect_session_tab_ids(&self, session_key: &str) -> Vec<String> {
        let target = if session_key.trim().is_empty() {
            self.active_session_key()
        } else {
            normalize_session_key(Some(session_key))
        };
        let mut ids = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for tab in self.native.list_tabs_for_session(Some(&target)) {
            if seen.insert(tab.tab_id.clone()) {
                ids.push(tab.tab_id);
            }
        }
        for tab in self.process.list_tabs_for_session(Some(&target)) {
            if seen.insert(tab.tab_id.clone()) {
                ids.push(tab.tab_id);
            }
        }
        ids
    }

    /// Batch-releases `HumanTakeover` locks across all Native + Chrome tabs in `session_key`.
    pub fn control_release_session(&self, session_key: &str) -> usize {
        let tab_ids = self.collect_session_tab_ids(session_key);
        self.control_lock.release_human_takeovers(&tab_ids)
    }

    /// Immediately ends active AI control leases across all Native + Chrome tabs in `session_key`.
    pub fn control_end_ai_lease_session(&self, session_key: &str) -> usize {
        let tab_ids = self.collect_session_tab_ids(session_key);
        self.control_lock.end_ai_leases(&tab_ids)
    }

    pub fn is_element_picker_active(&self, tab_id: &str) -> bool {
        if is_native_tab_id(tab_id) {
            self.native.is_element_picker_active(tab_id)
        } else {
            self.process.is_element_picker_active(tab_id)
        }
    }

    pub async fn disable_all_element_pickers(&self, except_tab_id: Option<&str>) {
        for id in self.native.active_picker_tab_ids() {
            if except_tab_id == Some(id.as_str()) {
                continue;
            }
            let _ = self.native.set_element_picker(&id, false).await;
        }
        for id in self.process.active_picker_tab_ids() {
            if except_tab_id == Some(id.as_str()) {
                continue;
            }
            let _ = self.process.set_element_picker(&id, false).await;
        }
    }

    pub async fn set_element_picker(&self, tab_id: &str, enabled: bool) -> Result<bool> {
        if enabled {
            self.disable_all_element_pickers(Some(tab_id)).await;
        }
        if is_native_tab_id(tab_id) {
            self.native.set_element_picker(tab_id, enabled).await
        } else {
            self.process.set_element_picker(tab_id, enabled).await
        }
    }

    pub async fn get_network_body(
        &self,
        tab_id: &str,
        request_id: &str,
    ) -> Result<BrowserNetworkBodyView> {
        let raw = if is_native_tab_id(tab_id) {
            self.native
                .get_network_response_body(tab_id, request_id, process::MAX_RESPONSE_BODY_BYTES)
                .await?
        } else {
            self.process
                .get_network_response_body(tab_id, request_id, process::MAX_RESPONSE_BODY_BYTES)
                .await?
        };
        let sanitized = if raw.base64_encoded {
            raw.body
        } else {
            redact_secret_text(&raw.body)
        };
        Ok(BrowserNetworkBodyView {
            body: sanitized,
            truncated: raw.truncated,
            base64_encoded: raw.base64_encoded,
            total_bytes: raw.total_bytes,
        })
    }

    pub fn allocate_devtools_subscription_id(&self) -> u32 {
        let mut id = self.next_devtools_sub_id.fetch_add(1, Ordering::Relaxed);
        if id == 0 {
            id = self.next_devtools_sub_id.fetch_add(1, Ordering::Relaxed);
        }
        id
    }

    pub async fn register_devtools_subscription(&self, subscription_id: u32, abort: AbortHandle) {
        if let Some(prev) = self
            .devtools_sub_tasks
            .lock()
            .await
            .insert(subscription_id, abort)
        {
            prev.abort();
        }
    }

    pub async fn remove_devtools_subscription_entry(&self, subscription_id: u32) {
        self.devtools_sub_tasks.lock().await.remove(&subscription_id);
    }

    pub async fn unsubscribe_devtools(&self, subscription_id: u32) -> bool {
        if let Some(abort) = self.devtools_sub_tasks.lock().await.remove(&subscription_id) {
            abort.abort();
            true
        } else {
            false
        }
    }

    /// Builds initial backlog events (tabs, control state, buffered console & network) for
    /// a freshly attached `browser_devtools_subscribe` channel.
    pub fn build_devtools_backlog(&self, tab_id: &str) -> Vec<Value> {
        let mut events = Vec::new();
        let is_native = is_native_tab_id(tab_id);
        let target_session = self.tab_session_key(tab_id).unwrap_or_else(|| {
            if is_native {
                self.native.active_session_key()
            } else {
                self.process.active_session_key()
            }
        });
        let tab_list = if is_native {
            let active_id = self.native.active_tab_id_for_session(&target_session);
            let tabs = self
                .native
                .list_tabs_for_session(Some(&target_session))
                .into_iter()
                .map(|info| self.build_tab_view(info, active_id.as_deref()))
                .collect();
            BrowserTabListView {
                tabs,
                active_tab_id: active_id,
            }
        } else {
            self.list_tabs_for_engine(BrowserEngineMode::Chrome, Some(&target_session))
        };
        events.push(json!({
            "type": "tabList",
            "sessionKey": target_session,
            "tabs": tab_list.tabs,
            "activeTabId": tab_list.active_tab_id,
        }));
        let ctrl = self.control_status(tab_id);
        events.push(json!({
            "type": "controlState",
            "tabId": tab_id,
            "state": ctrl,
        }));
        let console_items = if is_native {
            self.native.console_entries(tab_id, None, 0, 200)
        } else {
            self.process.console_entries(tab_id, None, 0, 200)
        };
        for entry in console_items {
            events.push(format_console_devtools_event(&entry));
        }
        let network_items = if is_native {
            self.native.network_entries(tab_id, None, None, 200)
        } else {
            self.process.network_entries(tab_id, None, None, 200)
        };
        for entry in network_items {
            events.extend(format_network_devtools_events(&entry, true));
        }
        events
    }

    pub fn map_devtools_event(&self, filter_tab_id: &str, ev: DevtoolsEvent) -> Vec<Value> {
        let filter_is_native = is_native_tab_id(filter_tab_id);
        let expected_session = self.tab_session_key(filter_tab_id).unwrap_or_else(|| {
            if filter_is_native {
                self.native.active_session_key()
            } else {
                self.process.active_session_key()
            }
        });
        match ev {
            DevtoolsEvent::Console { entry } => {
                if entry.tab_id == filter_tab_id {
                    vec![format_console_devtools_event(&entry)]
                } else {
                    Vec::new()
                }
            }
            DevtoolsEvent::Network { entry } => {
                if entry.tab_id == filter_tab_id {
                    format_network_devtools_events(&entry, is_native_tab_id(&entry.tab_id))
                } else {
                    Vec::new()
                }
            }
            DevtoolsEvent::TabUpdated { tab } => {
                if is_native_tab_id(&tab.tab_id) != filter_is_native {
                    return Vec::new();
                }
                if let Some(ref sk) = tab.session_key
                    && sk != &expected_session
                {
                    return Vec::new();
                }
                let active_id = if filter_is_native {
                    self.native.active_tab_id_for_session(&expected_session)
                } else {
                    self.process.active_tab_id_for_session(&expected_session)
                };
                let view = self.build_tab_view(tab, active_id.as_deref());
                vec![json!({
                    "type": "tabUpdated",
                    "tab": view,
                })]
            }
            DevtoolsEvent::TabClosed {
                tab_id,
                session_key,
            } => {
                if is_native_tab_id(&tab_id) != filter_is_native {
                    return Vec::new();
                }
                if let Some(ref sk) = session_key
                    && sk != &expected_session
                {
                    return Vec::new();
                }
                let list = if filter_is_native {
                    let active_id = self.native.active_tab_id_for_session(&expected_session);
                    let tabs = self
                        .native
                        .list_tabs_for_session(Some(&expected_session))
                        .into_iter()
                        .map(|info| self.build_tab_view(info, active_id.as_deref()))
                        .collect();
                    BrowserTabListView {
                        tabs,
                        active_tab_id: active_id,
                    }
                } else {
                    self.list_tabs_for_engine(BrowserEngineMode::Chrome, Some(&expected_session))
                };
                vec![json!({
                    "type": "tabList",
                    "sessionKey": expected_session,
                    "tabs": list.tabs,
                    "activeTabId": list.active_tab_id,
                })]
            }
            DevtoolsEvent::AiHighlight {
                tab_id,
                action,
                x,
                y,
                width,
                height,
            } => {
                if tab_id != filter_tab_id {
                    return Vec::new();
                }
                let kind = match action.trim().to_ascii_lowercase().as_str() {
                    "type" | "fill" | "input" => "type",
                    "hover" => "hover",
                    "scroll" => "scroll",
                    _ => "click",
                };
                vec![json!({
                    "type": "aiOverlay",
                    "overlay": {
                        "tabId": tab_id,
                        "kind": kind,
                        "point": { "x": x, "y": y },
                        "rect": { "x": x, "y": y, "width": width, "height": height },
                        "label": action,
                        "tsMs": now_epoch_ms(),
                    }
                })]
            }
            DevtoolsEvent::ElementPicked { tab_id, element } => {
                if tab_id != filter_tab_id {
                    return Vec::new();
                }
                vec![json!({
                    "type": "elementPicked",
                    "tabId": tab_id,
                    "element": element,
                })]
            }
            DevtoolsEvent::PickerStateChanged { tab_id, active } => {
                if tab_id != filter_tab_id {
                    return Vec::new();
                }
                vec![json!({
                    "type": "pickerState",
                    "tabId": tab_id,
                    "active": active,
                })]
            }
            DevtoolsEvent::LifecycleChanged { .. } => Vec::new(),
        }
    }

    // -----------------------------------------------------------------------
    // Plugin `browser.observe` Read-Only Snapshot (Plugin API 4.x)
    // -----------------------------------------------------------------------

    /// Returns a read-only summary for the `browser.observe` plugin capability without waking
    /// Chrome. Returns `None` when the browser runtime is not installed.
    pub async fn observe_snapshot(&self) -> Option<BrowserObserveSummary> {
        let available = self.is_runtime_available().await;
        if !available {
            return None;
        }
        let use_native = self.engine_mode() == BrowserEngineMode::Native && self.native.is_supported();
        let (running, active_tab_id, raw_tabs) = if use_native {
            let tabs = self.native.list_tabs();
            (!tabs.is_empty(), self.native.active_tab_id(), tabs)
        } else {
            let lifecycle = self.process.lifecycle_state();
            let running = matches!(
                lifecycle,
                BrowserLifecycleState::Running | BrowserLifecycleState::Idle
            );
            (running, self.process.active_tab_id(), self.process.list_tabs())
        };
        let tabs: Vec<BrowserObserveTab> = raw_tabs
            .iter()
            .map(|t| {
                let control_state = match self.control_lock.status(&t.tab_id).control {
                    BrowserControlState::Idle => "idle",
                    BrowserControlState::AiControlling { .. } => "aiControlling",
                    BrowserControlState::HumanTakeover { .. } => "humanTakeover",
                };
                BrowserObserveTab {
                    tab_id: t.tab_id.clone(),
                    title: t.title.clone(),
                    url: t.url.clone(),
                    active: active_tab_id.as_deref() == Some(t.tab_id.as_str()),
                    loading: t.loading,
                    control_state: control_state.to_owned(),
                }
            })
            .collect();

        let mut recent_console_errors = Vec::new();
        if let Some(target_tab) = active_tab_id
            .as_deref()
            .or_else(|| raw_tabs.first().map(|t| t.tab_id.as_str()))
        {
            let entries = if use_native {
                self.native.console_entries(target_tab, None, 0, 100)
            } else {
                self.process.console_entries(target_tab, None, 0, 100)
            };
            for entry in entries {
                let lvl = entry.level.to_ascii_lowercase();
                if lvl == "error" || lvl == "warn" || lvl == "warning" {
                    recent_console_errors.push(BrowserObserveConsoleError {
                        seq: entry.seq,
                        level: if lvl == "error" {
                            "error".to_owned()
                        } else {
                            "warn".to_owned()
                        },
                        message: entry.text,
                        ts_ms: entry.timestamp_ms,
                    });
                }
            }
        }

        Some(BrowserObserveSummary {
            available: true,
            running,
            active_tab_id,
            tabs,
            recent_console_errors,
            updated_at_ms: now_epoch_ms(),
        })
    }

    // -----------------------------------------------------------------------
    // Phase 4 Mobile Link (`mobile_link::bridge::MobileHostBackend`) Adapters
    // -----------------------------------------------------------------------

    pub async fn mobile_screen_status(&self) -> Value {
        let available = self.is_runtime_available().await;
        let list = self.list_tabs();
        let active_control = list
            .active_tab_id
            .as_deref()
            .map(|id| self.control_status(id));
        json!({
            "available": available,
            "running": matches!(
                self.process.lifecycle_state(),
                BrowserLifecycleState::Running | BrowserLifecycleState::Idle
            ),
            "activeTabId": list.active_tab_id,
            "tabs": list.tabs,
            "control": active_control,
        })
    }

    pub async fn mobile_screen_subscribe(
        self: &Arc<Self>,
        tab_id: Option<String>,
        max_width: u16,
        max_fps: u8,
        quality: u8,
    ) -> Result<Option<MobileScreenStreamHandle>> {
        let resolved_tab = tab_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| self.process.active_tab_id())
            .or_else(|| self.process.list_tabs().first().map(|t| t.tab_id.clone()));

        let Some(target_tab) = resolved_tab else {
            return Ok(None);
        };
        let Some(tab_info) = self.process.get_tab_info(&target_tab) else {
            return Ok(None);
        };

        self.ensure_fallback_ack_loop();
        let (sub_info, slot) = self
            .screencast
            .subscribe(&target_tab, StreamQualityPreset::Mobile);
        let every_nth = (60 / max_fps.clamp(1, 20) as u32).max(1);
        let max_w = (max_width as u32).clamp(240, 1280);
        let max_h = if tab_info.viewport_width > 0 {
            ((tab_info.viewport_height as u64 * max_w as u64) / tab_info.viewport_width as u64)
                .clamp(240, 1600) as u32
        } else {
            960
        };

        if let Err(err) = self
            .process
            .start_screencast(
                &target_tab,
                "jpeg",
                quality.clamp(30, 85),
                max_w,
                max_h,
                every_nth,
            )
            .await
        {
            self.screencast.unsubscribe(sub_info.stream_id);
            return Err(err);
        }

        let stream_id = sub_info.stream_id;
        let mgr_for_unsub = Arc::clone(self);
        let unsubscribe: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let mgr = Arc::clone(&mgr_for_unsub);
            tokio::spawn(async move {
                mgr.unsubscribe_stream(stream_id).await;
            });
        });

        Ok(Some(MobileScreenStreamHandle {
            stream_id,
            tab_id: target_tab,
            width: tab_info.viewport_width.min(u16::MAX as u32) as u16,
            height: tab_info.viewport_height.min(u16::MAX as u32) as u16,
            dpr: (tab_info.dpr_x100 as f32) / 100.0,
            slot,
            unsubscribe,
        }))
    }

    pub async fn mobile_screen_input(&self, payload: Value) -> Result<Value> {
        let tab_id = payload
            .get("tabId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| self.process.active_tab_id())
            .context("当前没有可操作的浏览器标签页。")?;

        let op = payload
            .get("op")
            .or_else(|| payload.get("type"))
            .or_else(|| payload.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();

        match op.as_str() {
            "takeover" => {
                let reason = payload
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let ctrl = self.control_takeover(&tab_id, "mobile-link", reason);
                Ok(json!({ "ok": true, "control": ctrl }))
            }
            "release" => {
                let ctrl = self.control_release(&tab_id);
                Ok(json!({ "ok": true, "control": ctrl }))
            }
            "tap" | "click" => {
                let x = payload.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                let y = payload.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                let button = payload
                    .get("button")
                    .and_then(Value::as_str)
                    .unwrap_or("left")
                    .to_owned();
                let click_count = payload
                    .get("clickCount")
                    .and_then(Value::as_i64)
                    .unwrap_or(1) as i32;
                self.dispatch_mouse_input(
                    &tab_id,
                    "mobile-link",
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
                self.dispatch_mouse_input(
                    &tab_id,
                    "mobile-link",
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
                Ok(json!({ "ok": true, "control": self.control_status(&tab_id) }))
            }
            "scroll" | "wheel" => {
                let x = payload.get("x").and_then(Value::as_f64).unwrap_or(0.0);
                let y = payload.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                let dx = payload.get("deltaX").and_then(Value::as_f64).unwrap_or(0.0);
                let dy = payload.get("deltaY").and_then(Value::as_f64).unwrap_or(0.0);
                self.control_lock
                    .auto_preempt_if_ai_controlling(&tab_id, "mobile-link");
                self.process
                    .dispatch_wheel(&tab_id, x, y, dx, dy, 0)
                    .await?;
                Ok(json!({ "ok": true, "control": self.control_status(&tab_id) }))
            }
            "text" | "inserttext" | "insert_text" => {
                let text = payload
                    .get("text")
                    .and_then(Value::as_str)
                    .context("Missing text field")?;
                self.insert_ime_text(&tab_id, "mobile-link", text).await?;
                Ok(json!({ "ok": true, "control": self.control_status(&tab_id) }))
            }
            "key" => {
                let key = payload
                    .get("key")
                    .and_then(Value::as_str)
                    .context("Missing key field")?
                    .to_owned();
                let code = payload
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or(&key)
                    .to_owned();
                let event_type = payload
                    .get("eventType")
                    .and_then(Value::as_str)
                    .unwrap_or("keyDown")
                    .to_owned();
                let modifiers = payload
                    .get("modifiers")
                    .and_then(Value::as_i64)
                    .unwrap_or(0) as i32;
                self.dispatch_key_input(
                    &tab_id,
                    "mobile-link",
                    KeyDispatchInput {
                        event_type,
                        key,
                        code,
                        text: payload.get("text").and_then(Value::as_str).map(str::to_owned),
                        windows_virtual_key_code: payload
                            .get("windowsVirtualKeyCode")
                            .and_then(Value::as_i64)
                            .map(|v| v as i32),
                        modifiers,
                        semantic_command: payload
                            .get("semanticCommand")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                    },
                )
                .await?;
                Ok(json!({ "ok": true, "control": self.control_status(&tab_id) }))
            }
            "navigate" => {
                let nav_action = payload
                    .get("navAction")
                    .or_else(|| payload.get("action"))
                    .and_then(Value::as_str)
                    .unwrap_or("goto");
                let url = payload
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let tab = self
                    .navigate_tab(&tab_id, nav_action, url, "mobile-link")
                    .await?;
                Ok(json!({ "ok": true, "tab": tab }))
            }
            "activatetab" | "activate_tab" => {
                let tab = self.activate_tab(&tab_id).await?;
                Ok(json!({ "ok": true, "tab": tab }))
            }
            other => bail!("不支持的移动端浏览器输入操作：'{other}'"),
        }
    }

    // -----------------------------------------------------------------------
    // Graceful Shutdown (App Exit)
    // -----------------------------------------------------------------------

    pub async fn shutdown_all(&self, grace: Duration) {
        self.runtime.cancel_install();
        self.native.shutdown_all();
        {
            let mut tasks = self.remote_stream_tasks.lock().await;
            for (_, handle) in tasks.drain() {
                handle.abort();
            }
        }
        {
            let mut dt_tasks = self.devtools_sub_tasks.lock().await;
            for (_, handle) in dt_tasks.drain() {
                handle.abort();
            }
        }
        let _ = tokio::time::timeout(grace, async {
            self.tunnel.stop_all_ssh_forwards().await;
            self.tunnel.unregister_all_mcp().await;
            self.tunnel.cleanup_all_reply_suggestions().await;
            if let Some((mcp_port, _)) = self.mcp_server.stop().await {
                self.blocked_ports.unblock_port(mcp_port);
            }
            *self.tracked_mcp_port.lock().await = None;
            let _ = self.process.shutdown(grace).await;
            self.clear_tracked_cdp_port().await;
        })
        .await;
    }
}

impl RemoteBinaryHandler for BrowserManager {
    fn on_media_input(&self, client_id: String, packet: BinaryPacket) -> RemoteBoxFuture<'_, ()> {
        Box::pin(async move {
            let owner = format!("remote:{client_id}");
            if let Err(err) = self.handle_binary_input_packet(&owner, packet).await {
                crate::logging::info(&format!(
                    "ignored invalid remote browser binary input from {client_id}: {err:#}"
                ));
            }
        })
    }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async fn load_runtime_options(ssh: &SshStore) -> BrowserRuntimeOptions {
    let settings = ssh.get_settings().await.unwrap_or_default();
    let trim_opt = |s: String| {
        let t = s.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_owned())
        }
    };
    BrowserRuntimeOptions {
        custom_executable_path: trim_opt(settings.browser_custom_executable_path),
        mirror_mode: BrowserMirrorMode::from_str_lossy(&settings.browser_mirror_mode),
        custom_mirror_base: trim_opt(settings.browser_custom_mirror_base),
        download_proxy: trim_opt(settings.browser_download_proxy),
    }
}

fn primary_button_from_mask(buttons: u8) -> &'static str {
    if (buttons & 1) != 0 {
        "left"
    } else if (buttons & 2) != 0 {
        "right"
    } else if (buttons & 4) != 0 {
        "middle"
    } else {
        "none"
    }
}

fn detect_codec_and_dimensions(bytes: &[u8]) -> (MediaCodec, Option<(u16, u16)>) {
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offset 16..24.
    if bytes.len() >= 24 && bytes[0..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return (
            MediaCodec::Png,
            Some((w.min(u16::MAX as u32) as u16, h.min(u16::MAX as u32) as u16)),
        );
    }
    // WebP signature: RIFF....WEBP
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return (MediaCodec::Webp, None);
    }
    // JPEG SOF0/SOF1/SOF2 marker scan for actual encoded pixel dimensions.
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut i = 2usize;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xFF {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if i + 2 > bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > bytes.len() {
                break;
            }
            if matches!(
                marker,
                0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE | 0xCF
            ) && seg_len >= 7
            {
                let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]);
                let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]);
                return (MediaCodec::Jpeg, Some((w, h)));
            }
            i += seg_len;
        }
    }
    (MediaCodec::Jpeg, None)
}

fn handle_raw_cdp_screencast_frame(
    process: &ChromeProcessManager,
    hub: &BrowserScreencastHub,
    control_lock: &BrowserControlLock,
    raw: RawScreencastFrame,
) {
    let Ok(image_bytes) = BASE64_STD.decode(raw.data_base64.as_bytes()) else {
        let proc_clone = process.clone();
        let tab_id = raw.tab_id;
        let sid = raw.cdp_session_id;
        tokio::spawn(async move {
            let _ = proc_clone.ack_screencast_frame(&tab_id, sid).await;
        });
        return;
    };

    let (codec, parsed_dims) = detect_codec_and_dimensions(&image_bytes);
    let tab_info = process.get_tab_info(&raw.tab_id);
    let css_w = tab_info
        .as_ref()
        .map(|t| t.viewport_width.min(u16::MAX as u32) as u16)
        .filter(|&w| w > 0)
        .unwrap_or(raw.device_width.max(1));
    let css_h = tab_info
        .as_ref()
        .map(|t| t.viewport_height.min(u16::MAX as u32) as u16)
        .filter(|&h| h > 0)
        .unwrap_or(raw.device_height.max(1));
    let dpr_x100 = tab_info.as_ref().map(|t| t.dpr_x100).unwrap_or(100);
    let (pixel_w, pixel_h) = parsed_dims.unwrap_or((raw.device_width.max(css_w), raw.device_height.max(css_h)));

    let frame = IncomingCdpFrame {
        codec,
        dpr_x100,
        css_width: css_w,
        css_height: css_h,
        pixel_width: pixel_w,
        pixel_height: pixel_h,
        cdp_session_id: raw.cdp_session_id,
        capture_ts_ms: raw.timestamp_ms,
        ai_controlling: control_lock.is_ai_controlling(&raw.tab_id),
        human_preempted: control_lock.is_human_takeover(&raw.tab_id),
        image_bytes,
    };

    match hub.publish_cdp_frame(&raw.tab_id, &frame) {
        Ok(Some(ack_sid)) => {
            let proc_clone = process.clone();
            let tab_id = raw.tab_id;
            tokio::spawn(async move {
                let _ = proc_clone.ack_screencast_frame(&tab_id, ack_sid).await;
            });
        }
        Ok(None) => {}
        Err(_) => {
            let proc_clone = process.clone();
            let tab_id = raw.tab_id;
            let sid = raw.cdp_session_id;
            tokio::spawn(async move {
                let _ = proc_clone.ack_screencast_frame(&tab_id, sid).await;
            });
        }
    }
}

fn format_chrome_tab_activity_event(ev: &DevtoolsEvent) -> Option<Value> {
    match ev {
        DevtoolsEvent::TabUpdated { tab } => Some(json!({
            "action": "updated",
            "tabId": tab.tab_id,
            "sessionKey": tab.session_key,
            "url": tab.url,
        })),
        DevtoolsEvent::TabClosed {
            tab_id,
            session_key,
        } => Some(json!({
            "action": "closed",
            "tabId": tab_id,
            "sessionKey": session_key,
        })),
        DevtoolsEvent::Console { .. }
        | DevtoolsEvent::Network { .. }
        | DevtoolsEvent::LifecycleChanged { .. }
        | DevtoolsEvent::AiHighlight { .. }
        | DevtoolsEvent::ElementPicked { .. }
        | DevtoolsEvent::PickerStateChanged { .. } => None,
    }
}

fn format_console_devtools_event(entry: &ConsoleEntry) -> Value {
    let level = match entry.level.trim().to_ascii_lowercase().as_str() {
        "error" | "assert" => "error",
        "warn" | "warning" => "warn",
        "info" => "info",
        "debug" | "trace" => "debug",
        _ => "log",
    };
    let stack = if entry.stack_frames.is_empty() {
        None
    } else {
        Some(truncate_utf8(
            &redact_secret_text(&entry.stack_frames.join("\n")),
            4096,
        ))
    };
    json!({
        "type": "console",
        "tabId": entry.tab_id,
        "seq": entry.seq,
        "level": level,
        "text": truncate_utf8(&redact_secret_text(&entry.text), 4096),
        "stack": stack,
        "sourceUrl": entry.source_url,
        "lineNumber": entry.line_number,
        "timestampMs": entry.timestamp_ms,
    })
}

fn format_network_devtools_events(entry: &NetworkEntry, include_initial_request: bool) -> Vec<Value> {
    let mut out = Vec::new();
    let has_response = entry.status.is_some();
    let has_failed = entry.failed_error.is_some();

    if include_initial_request || (!has_response && !has_failed) {
        out.push(json!({
            "type": "networkRequest",
            "tabId": entry.tab_id,
            "requestId": entry.request_id,
            "method": entry.method,
            "url": entry.url,
            "resourceType": entry.resource_type.as_deref().unwrap_or("Other"),
            "requestHeaders": redact_headers(&entry.request_headers),
            "startedAtMs": entry.started_at_ms,
        }));
    }
    if let Some(status) = entry.status {
        out.push(json!({
            "type": "networkResponse",
            "tabId": entry.tab_id,
            "requestId": entry.request_id,
            "status": status,
            "statusText": entry.status_text,
            "responseHeaders": redact_headers(&entry.response_headers),
            "mimeType": entry.mime_type,
            "encodedDataLength": entry.encoded_data_length,
            "durationMs": entry.duration_ms,
        }));
    }
    if let Some(err_text) = &entry.failed_error {
        out.push(json!({
            "type": "networkFailed",
            "tabId": entry.tab_id,
            "requestId": entry.request_id,
            "errorText": err_text,
            "durationMs": entry.duration_ms,
        }));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_png_and_jpeg_dimensions_without_external_image_crates() {
        // Minimal 1280x800 PNG header
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&1280u32.to_be_bytes());
        png.extend_from_slice(&800u32.to_be_bytes());
        let (codec, dims) = detect_codec_and_dimensions(&png);
        assert_eq!(codec, MediaCodec::Png);
        assert_eq!(dims, Some((1280, 800)));

        // Minimal JPEG SOI + SOF0 segment (640x480)
        let jpeg = vec![
            0xFF, 0xD8, // SOI
            0xFF, 0xC0, // SOF0
            0x00, 0x0B, // length = 11
            0x08, // precision
            0x01, 0xE0, // height = 480
            0x02, 0x80, // width = 640
            0x01, 0x01, 0x11, 0x00,
        ];
        let (codec2, dims2) = detect_codec_and_dimensions(&jpeg);
        assert_eq!(codec2, MediaCodec::Jpeg);
        assert_eq!(dims2, Some((640, 480)));
    }

    #[test]
    fn control_state_view_maps_snake_case_modes_for_frontend() {
        let idle = BrowserControlStateView::from_status_view(&BrowserControlStatusView {
            tab_id: "t1".into(),
            control: BrowserControlState::Idle,
        });
        assert_eq!(idle.mode, "idle");

        let ai = BrowserControlStateView::from_status_view(&BrowserControlStatusView {
            tab_id: "t1".into(),
            control: BrowserControlState::AiControlling {
                cascade_id: "c1".into(),
                op_id: "op1".into(),
                tool_name: "browser_click".into(),
                since_ms: 123,
            },
        });
        assert_eq!(ai.mode, "ai_controlling");
        assert_eq!(ai.cascade_id.as_deref(), Some("c1"));

        let human = BrowserControlStateView::from_status_view(&BrowserControlStatusView {
            tab_id: "t1".into(),
            control: BrowserControlState::HumanTakeover {
                owner_client_id: "local-desktop".into(),
                reason: Some("user_input".into()),
                since_ms: 456,
            },
        });
        assert_eq!(human.mode, "human_takeover");
        assert_eq!(human.since_ms, Some(456));
    }

    #[test]
    fn map_devtools_event_filters_cross_session_tab_updates_and_closes() {
        let tmp = std::env::temp_dir().join(format!(
            "anticode-brwmgr-test-{}",
            uuid::Uuid::new_v4()
        ));
        let ssh = SshStore::new(tmp.clone());
        let mgr = BrowserManager::new(tmp.clone(), ssh);
        mgr.set_active_session("sess-a");

        // TabUpdated belonging to sess-b must be filtered out when subscriber is in sess-a
        let foreign_update = DevtoolsEvent::TabUpdated {
            tab: BrowserTabInfo {
                tab_id: "nat-foreign".into(),
                target_id: "browser-native-foreign".into(),
                url: "https://other.example".into(),
                title: "Other".into(),
                loading: false,
                can_go_back: false,
                can_go_forward: false,
                viewport_width: 800,
                viewport_height: 600,
                dpr_x100: 100,
                mobile: false,
                session_key: Some("sess-b".into()),
            },
        };
        assert!(mgr.map_devtools_event("nat-sub-a", foreign_update).is_empty());

        // TabUpdated belonging to sess-a passes through with sessionKey serialized as camelCase
        let local_update = DevtoolsEvent::TabUpdated {
            tab: BrowserTabInfo {
                tab_id: "nat-local".into(),
                target_id: "browser-native-local".into(),
                url: "https://local.example".into(),
                title: "Local".into(),
                loading: false,
                can_go_back: false,
                can_go_forward: false,
                viewport_width: 800,
                viewport_height: 600,
                dpr_x100: 100,
                mobile: false,
                session_key: Some("sess-a".into()),
            },
        };
        let mapped = mgr.map_devtools_event("nat-sub-a", local_update);
        assert_eq!(mapped.len(), 1);
        assert_eq!(mapped[0]["type"], "tabUpdated");
        assert_eq!(mapped[0]["tab"]["sessionKey"], "sess-a");

        // TabClosed from sess-b (e.g. LRU eviction) must NOT emit tabList to sess-a subscriber
        let foreign_close = DevtoolsEvent::TabClosed {
            tab_id: "nat-foreign".into(),
            session_key: Some("sess-b".into()),
        };
        assert!(mgr.map_devtools_event("nat-sub-a", foreign_close).is_empty());

        // TabClosed from sess-a emits tabList scoped strictly to sess-a
        let local_close = DevtoolsEvent::TabClosed {
            tab_id: "nat-local".into(),
            session_key: Some("sess-a".into()),
        };
        let closed_mapped = mgr.map_devtools_event("nat-sub-a", local_close);
        assert_eq!(closed_mapped.len(), 1);
        assert_eq!(closed_mapped[0]["type"], "tabList");
        assert_eq!(closed_mapped[0]["sessionKey"], "sess-a");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn browser_manager_applies_persisted_engine_mode_consistently() {
        let tmp = std::env::temp_dir().join(format!(
            "anticode-brwengine-test-{}",
            uuid::Uuid::new_v4()
        ));
        let ssh = SshStore::new(tmp.clone());
        let saved = ssh
            .save_settings(crate::ssh::AppSettings {
                browser_engine_mode: "chrome".into(),
                ..crate::ssh::AppSettings::default()
            })
            .await
            .unwrap();
        assert_eq!(saved.browser_engine_mode, "chrome");

        let mgr = BrowserManager::new(tmp.clone(), ssh.clone());
        assert_eq!(mgr.engine_mode(), BrowserEngineMode::Native);

        let loaded = ssh.get_settings().await.unwrap();
        let restored_mode = BrowserEngineMode::from_str_lossy(&loaded.browser_engine_mode);
        assert_eq!(mgr.set_engine_mode(restored_mode), BrowserEngineMode::Chrome);
        assert_eq!(mgr.engine_mode(), BrowserEngineMode::Chrome);
        assert_eq!(mgr.engine_status().await.mode, BrowserEngineMode::Chrome);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn format_chrome_tab_activity_event_forwards_only_tab_lifecycle_events() {
        let updated = DevtoolsEvent::TabUpdated {
            tab: BrowserTabInfo {
                tab_id: "tab-remote-1".into(),
                target_id: "tgt-1".into(),
                url: "https://example.com/".into(),
                title: "Example".into(),
                loading: false,
                can_go_back: false,
                can_go_forward: false,
                viewport_width: 1280,
                viewport_height: 800,
                dpr_x100: 100,
                mobile: false,
                session_key: Some("local::/proj::conv-1".into()),
            },
        };
        let up_payload = format_chrome_tab_activity_event(&updated).unwrap();
        assert_eq!(up_payload["action"], "updated");
        assert_eq!(up_payload["tabId"], "tab-remote-1");
        assert_eq!(up_payload["sessionKey"], "local::/proj::conv-1");

        let closed = DevtoolsEvent::TabClosed {
            tab_id: "tab-remote-1".into(),
            session_key: Some("local::/proj::conv-1".into()),
        };
        let close_payload = format_chrome_tab_activity_event(&closed).unwrap();
        assert_eq!(close_payload["action"], "closed");
        assert_eq!(close_payload["tabId"], "tab-remote-1");
        assert_eq!(close_payload["sessionKey"], "local::/proj::conv-1");

        let console_ev = DevtoolsEvent::Console {
            entry: ConsoleEntry {
                seq: 1,
                tab_id: "tab-remote-1".into(),
                level: "log".into(),
                text: "hello".into(),
                source_url: None,
                line_number: None,
                stack_frames: Vec::new(),
                timestamp_ms: 1,
            },
        };
        assert!(format_chrome_tab_activity_event(&console_ev).is_none());
    }

    #[test]
    fn map_devtools_event_maps_element_picked_and_picker_state_for_matching_tab_only() {
        let tmp = std::env::temp_dir().join(format!(
            "anticode-brwpicker-map-{}",
            uuid::Uuid::new_v4()
        ));
        let ssh = SshStore::new(tmp.clone());
        let mgr = BrowserManager::new(tmp.clone(), ssh);

        let picked = DevtoolsEvent::ElementPicked {
            tab_id: "tab-1".into(),
            element: json!({
                "selector": "#hero-btn",
                "tagName": "button",
                "id": "hero-btn",
                "classes": ["cta"],
                "text": "Launch",
                "htmlSnippet": "<button id=\"hero-btn\">Launch</button>",
                "rect": { "x": 10, "y": 20, "width": 100, "height": 32 },
                "url": "http://localhost:5173/",
                "title": "App"
            }),
        };
        assert!(mgr.map_devtools_event("tab-other", picked.clone()).is_empty());
        let mapped_pick = mgr.map_devtools_event("tab-1", picked);
        assert_eq!(mapped_pick.len(), 1);
        assert_eq!(mapped_pick[0]["type"], "elementPicked");
        assert_eq!(mapped_pick[0]["tabId"], "tab-1");
        assert_eq!(mapped_pick[0]["element"]["selector"], "#hero-btn");

        let state = DevtoolsEvent::PickerStateChanged {
            tab_id: "tab-1".into(),
            active: true,
        };
        assert!(mgr.map_devtools_event("tab-other", state.clone()).is_empty());
        let mapped_state = mgr.map_devtools_event("tab-1", state);
        assert_eq!(mapped_state.len(), 1);
        assert_eq!(mapped_state[0]["type"], "pickerState");
        assert_eq!(mapped_state[0]["tabId"], "tab-1");
        assert_eq!(mapped_state[0]["active"], true);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn close_tab_interrupts_in_flight_ai_action_before_closing() {
        let tmp = std::env::temp_dir().join(format!(
            "anticode-brwclose-ai-{}",
            uuid::Uuid::new_v4()
        ));
        let ssh = SshStore::new(tmp.clone());
        let mgr = BrowserManager::new(tmp.clone(), ssh);

        let guard = mgr
            .control_lock()
            .begin_ai_action(
                "nat-ai-close",
                "c1",
                "browser_click",
                crate::approval_policy::BrowserToolRiskTier::L1Interact,
            )
            .unwrap();
        let cancel_rx = guard.cancel_receiver();
        assert!(!*cancel_rx.borrow());

        // close_tab must cancel in-flight AI op via control_lock.remove_tab before closing
        let _ = mgr.close_tab("nat-ai-close").await;
        assert!(
            *cancel_rx.borrow(),
            "in-flight AI op must be cancelled when closing tab"
        );
        assert_eq!(mgr.control_status("nat-ai-close").mode, "idle");

        drop(guard);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn session_control_release_and_end_ai_lease_cover_native_and_chrome_without_cross_session_leak() {
        let tmp = std::env::temp_dir().join(format!(
            "anticode-brwsess-ctrl-{}",
            uuid::Uuid::new_v4()
        ));
        let ssh = SshStore::new(tmp.clone());
        let mgr = BrowserManager::new(tmp.clone(), ssh);

        mgr.native.insert_test_tab_for_session("nat-a1", "sess-a");
        mgr.process.insert_test_tab_for_session("tab-a2", "sess-a");
        mgr.native.insert_test_tab_for_session("nat-b1", "sess-b");
        mgr.process.insert_test_tab_for_session("tab-b2", "sess-b");

        // 1. Put sess-a (both native + chrome) and sess-b into HumanTakeover
        mgr.control_takeover("nat-a1", "local-desktop", Some("user".into()));
        mgr.control_takeover("tab-a2", "remote:cli1", Some("user".into()));
        mgr.control_takeover("nat-b1", "local-desktop", Some("user".into()));

        let released_a = mgr.control_release_session("sess-a");
        assert_eq!(released_a, 2);
        assert_eq!(mgr.control_status("nat-a1").mode, "idle");
        assert_eq!(mgr.control_status("tab-a2").mode, "idle");
        // sess-b must stay untouched
        assert_eq!(mgr.control_status("nat-b1").mode, "human_takeover");

        // 2. Put sess-a (both native + chrome) and sess-b into AI lease window
        let ga1 = mgr
            .control_lock()
            .begin_ai_action(
                "nat-a1",
                "c-a",
                "browser_click",
                crate::approval_policy::BrowserToolRiskTier::L1Interact,
            )
            .unwrap();
        let ga2 = mgr
            .control_lock()
            .begin_ai_action(
                "tab-a2",
                "c-a",
                "browser_type",
                crate::approval_policy::BrowserToolRiskTier::L1Interact,
            )
            .unwrap();
        let gb2 = mgr
            .control_lock()
            .begin_ai_action(
                "tab-b2",
                "c-b",
                "browser_state",
                crate::approval_policy::BrowserToolRiskTier::L0ReadOnly,
            )
            .unwrap();
        drop(ga1);
        drop(ga2);
        drop(gb2);

        assert_eq!(mgr.control_status("nat-a1").mode, "ai_controlling");
        assert_eq!(mgr.control_status("tab-a2").mode, "ai_controlling");
        assert_eq!(mgr.control_status("tab-b2").mode, "ai_controlling");

        let ended_a = mgr.control_end_ai_lease_session("sess-a");
        assert_eq!(ended_a, 2);
        assert_eq!(mgr.control_status("nat-a1").mode, "idle");
        assert_eq!(mgr.control_status("tab-a2").mode, "idle");
        // sess-b AI lease and HumanTakeover remain untouched
        assert_eq!(mgr.control_status("tab-b2").mode, "ai_controlling");
        assert_eq!(mgr.control_status("nat-b1").mode, "human_takeover");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn explicit_chrome_engine_override_reads_switches_and_migrates_without_mutating_native_mode() {
        let tmp = std::env::temp_dir().join(format!(
            "anticode-brwengine-override-{}",
            uuid::Uuid::new_v4()
        ));
        let ssh = SshStore::new(tmp.clone());
        let mgr = BrowserManager::new(tmp.clone(), ssh);
        assert_eq!(mgr.engine_mode(), BrowserEngineMode::Native);

        // Seed both Native and Chrome tabs in draft & regular sessions
        mgr.native.insert_test_tab_for_session("nat-draft", "temp:draft-1");
        mgr.process.insert_test_tab_for_session("tab-draft", "temp:draft-1");
        mgr.native.insert_test_tab_for_session("nat-s2", "sess-2");
        mgr.process.insert_test_tab_for_session("tab-s2", "sess-2");

        // 1. Explicit Chrome override on list_tabs_for_engine & set_active_session_for_engine
        //    returns Chrome tabs even while persisted engine_mode() stays Native.
        let chrome_s2 = mgr.set_active_session_for_engine(BrowserEngineMode::Chrome, "sess-2");
        assert_eq!(chrome_s2.tabs.len(), 1);
        assert_eq!(chrome_s2.tabs[0].tab_id, "tab-s2");
        assert_eq!(chrome_s2.active_tab_id.as_deref(), Some("tab-s2"));
        assert_eq!(mgr.engine_mode(), BrowserEngineMode::Native);

        let chrome_listed = mgr.list_tabs_for_engine(BrowserEngineMode::Chrome, Some("sess-2"));
        assert_eq!(chrome_listed.tabs.len(), 1);
        assert_eq!(chrome_listed.tabs[0].tab_id, "tab-s2");

        // Native view for sess-2 remains completely intact (checked directly on native manager
        // since unit tests have no Tauri main window attached for `native.is_supported()`).
        let native_listed = mgr.native.list_tabs_for_session(Some("sess-2"));
        assert_eq!(native_listed.len(), 1);
        assert_eq!(native_listed[0].tab_id, "nat-s2");

        // 2. Migrating a draft session under explicit Chrome override migrates BOTH Chrome and
        //    Native ownership so switching back to Native never loses draft tabs, while returning
        //    the Chrome tab list and leaving engine_mode() == Native.
        let migrated_chrome = mgr.migrate_session_for_engine(
            BrowserEngineMode::Chrome,
            "temp:draft-1",
            "sess-promoted",
        );
        assert_eq!(migrated_chrome.tabs.len(), 1);
        assert_eq!(migrated_chrome.tabs[0].tab_id, "tab-draft");
        assert_eq!(
            migrated_chrome.tabs[0].session_key.as_deref(),
            Some("sess-promoted")
        );
        assert_eq!(mgr.engine_mode(), BrowserEngineMode::Native);

        let migrated_native = mgr.native.list_tabs_for_session(Some("sess-promoted"));
        assert_eq!(migrated_native.len(), 1);
        assert_eq!(migrated_native[0].tab_id, "nat-draft");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
