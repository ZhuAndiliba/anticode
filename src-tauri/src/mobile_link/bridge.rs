//! BaoCode Link v2 workspace/session/chat/approval/quota bridge.
//!
//! Decoupled from Tauri's `AppState` via [`MobileHostBackend`] so the entire
//! wire protocol, trajectory codec, approval mapping, quota pool matching,
//! and choice selection logic can be thoroughly unit-tested in `anticode`.

use super::{
    frame::write_raw_frame,
    pairing::now_epoch_ms,
    peer::{LinkPeerHandle, LinkRpcError, link_errors},
};
use crate::{
    approval_policy::{
        ApprovalDecisionOptions, BROWSER_MCP_SERVER_NAME, evaluate_approval_decision,
        is_browser_approval_item, should_auto_approve_with_options,
    },
    chat::{self, ApprovalResponse, FileDiffItem, Model, PendingApproval, UserQuotaSummary},
    chat_ops::{ImageAttachment, SendOptions},
    remote_workspace::protocol::LatestFrameSlot,
};
use anyhow::Result;
use base64::Engine as _;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    pin::Pin,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Mutex, RwLock, Semaphore};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type MediaImageBytes = (String, Vec<u8>);
type MediaImageCacheMap = HashMap<(String, String), Option<(String, String)>>;

const MAX_TOOL_OUTPUT_CHARS: usize = 64 * 1024;
const SWARM_WORKER_ID_PREFIX: &str = "swarm-worker:";
const MAX_SWARM_WORKER_CHILDREN: usize = 240;
const MAX_KILLED_WORKER_CHILDREN: usize = 200;
const MAX_SWARM_FETCH_CONCURRENCY: usize = 6;
const SWARM_WORKER_FETCH_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SWARM_WORKER_CACHE_ENTRIES: usize = 64;
const MAX_SESSIONS_LISTED: usize = 120;
const MAX_PROJECT_FILES: usize = 20_000;
const MAX_MOBILE_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_MOBILE_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_HISTORY_USER_IMAGE_BYTES: usize = 2 * 1024 * 1024;
const MAX_SESSION_HISTORY_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_MEDIA_IMAGE_CACHE_ENTRIES: usize = 128;
const FOLLOW_POLL_ACTIVE_MS: u64 = 550;
const FOLLOW_POLL_IDLE_MS: u64 = 2_400;
const STATE_POLL_ACTIVE_MS: u64 = 1_000;
const STATE_POLL_IDLE_MS: u64 = 2_500;
const QUOTA_CACHE_TTL_MS: u64 = 30_000;
const WAITING_STATUS: &str = "CORTEX_STEP_STATUS_WAITING";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SummaryStatusKind {
    Running,
    NeedsInput,
    Idle,
    Canceled,
    Error,
}

pub(crate) fn classify_summary_status(status: &str) -> SummaryStatusKind {
    let lower = status.to_ascii_lowercase();
    if lower.contains("cancel") {
        SummaryStatusKind::Canceled
    } else if lower.contains("error") {
        SummaryStatusKind::Error
    } else if lower.contains("waiting") {
        SummaryStatusKind::NeedsInput
    } else if lower.contains("running")
        || lower.contains("active")
        || lower.contains("streaming")
        || lower.contains("background")
    {
        SummaryStatusKind::Running
    } else {
        SummaryStatusKind::Idle
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionActivityEvent {
    /// A turn was just dispatched (send / approval answer); LS may take a moment to flip to running.
    Dispatched { real_session_id: String },
    /// A followed session was observed actively running (not waiting/canceled/error).
    ObservedRunning { real_session_id: String },
    /// A session was manually stopped or observed canceled.
    Canceled { real_session_id: String },
    /// A draft session materialized into a real conversation id for this connected phone.
    DraftMapped {
        real_session_id: String,
        draft_session_id: String,
    },
}

pub type SessionActivityCallback = Arc<dyn Fn(SessionActivityEvent) + Send + Sync>;

#[derive(Debug, Clone)]
pub struct HostProjectRecord {
    pub host: String,
    pub host_label: String,
    pub path: String,
    pub name: String,
    pub pinned: bool,
}

#[derive(Debug, Clone)]
pub struct HostConversationRecord {
    pub host: String,
    pub host_label: String,
    pub project_path: String,
    pub summary: chat::ConversationSummary,
}

#[derive(Debug, Clone)]
pub struct RawTrajectorySnapshot {
    pub cascade_id: String,
    pub trajectory_id: String,
    pub status: String,
    pub steps: Vec<Value>,
    pub waiting_steps: Vec<(u32, Value)>,
    pub workspace_paths: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct HostDefaults {
    pub default_model: String,
    pub default_effort: String,
    pub approval_policy: String,
}

#[derive(Debug, Clone)]
pub enum ProjectFileRead {
    Text(String),
    Binary,
    TooLarge(u64),
}

#[derive(Debug, Clone)]
pub enum ProjectImageRead {
    Data { mime: String, bytes: Vec<u8> },
    TooLarge(u64),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileExtensionRecord {
    /// `"skill"` | `"mcp"` | `"plugin"` | `"agent"`
    pub kind: String,
    /// `"user"` | `"project"` | `"local"` | `"plugin"`
    pub scope: String,
    pub name: String,
    pub description: String,
    pub project: Option<String>,
    pub enabled: Option<bool>,
}

/// Fused Swarm state plus optional pre-populated worker raw steps keyed by worker `conversation_id`.
#[derive(Debug, Default, Clone)]
pub struct MobileSwarmView {
    pub snapshot: crate::swarm::MobileSwarmSnapshot,
    pub worker_steps: HashMap<String, Vec<Value>>,
}

/// Subscription handle returned by host backend for Phase 4 mobile browser `screenStream`.
#[derive(Clone)]
pub struct MobileScreenStreamHandle {
    pub stream_id: u32,
    pub tab_id: String,
    pub width: u16,
    pub height: u16,
    pub dpr: f32,
    pub slot: Arc<LatestFrameSlot>,
    pub unsubscribe: Arc<dyn Fn() + Send + Sync>,
}

/// Abstract host operations backed by Tauri `AppState` in production and a mock in tests.
pub trait MobileHostBackend: Send + Sync {
    fn list_projects(&self) -> BoxFuture<'_, Result<Vec<HostProjectRecord>>>;
    fn list_conversations(&self) -> BoxFuture<'_, Result<Vec<HostConversationRecord>>>;
    fn list_models(&self, host: String) -> BoxFuture<'_, Result<Vec<Model>>>;
    fn get_defaults(&self) -> BoxFuture<'_, Result<HostDefaults>>;
    fn get_quota(&self, host: String) -> BoxFuture<'_, Result<UserQuotaSummary>>;
    fn fetch_trajectory(
        &self,
        host: String,
        cascade_id: String,
    ) -> BoxFuture<'_, Result<RawTrajectorySnapshot>>;
    fn get_diffs(
        &self,
        host: String,
        cascade_id: String,
        project_path: String,
    ) -> BoxFuture<'_, Result<Vec<FileDiffItem>>>;
    fn list_project_files(
        &self,
        host: String,
        project_path: String,
        limit: usize,
    ) -> BoxFuture<'_, Result<(Vec<String>, bool)>>;
    fn list_project_folder(
        &self,
        host: String,
        project_path: String,
        rel_path: String,
    ) -> BoxFuture<'_, Result<(Vec<String>, Vec<String>)>>;
    fn read_project_file(
        &self,
        host: String,
        project_path: String,
        rel_path: String,
    ) -> BoxFuture<'_, Result<ProjectFileRead>>;
    fn read_project_image(
        &self,
        host: String,
        project_path: String,
        rel_path: String,
        max_bytes: usize,
    ) -> BoxFuture<'_, Result<ProjectImageRead>>;
    fn undo_diffs(
        &self,
        host: String,
        cascade_id: String,
        project_path: String,
        paths: Option<Vec<String>>,
    ) -> BoxFuture<'_, Result<()>>;
    fn start_conversation(&self, host: String, project_path: String) -> BoxFuture<'_, Result<String>>;
    fn dispatch_message(
        &self,
        host: String,
        cascade_id: String,
        model: String,
        text: String,
        opts: SendOptions,
    ) -> BoxFuture<'_, Result<()>>;
    fn cancel_conversation(&self, host: String, cascade_id: String) -> BoxFuture<'_, Result<()>>;
    fn respond_approval(
        &self,
        host: String,
        cascade_id: String,
        response: ApprovalResponse,
    ) -> BoxFuture<'_, Result<()>>;
    fn update_conversation(
        &self,
        host: String,
        cascade_id: String,
        input: chat::UpdateConversationInput,
    ) -> BoxFuture<'_, Result<()>>;
    fn delete_conversation(&self, host: String, cascade_id: String) -> BoxFuture<'_, Result<()>>;
    fn pin_project(
        &self,
        _host: String,
        _project_path: String,
        _pinned: bool,
    ) -> BoxFuture<'_, Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn fetch_swarm_view(
        &self,
        _host: String,
        _cascade_id: String,
    ) -> BoxFuture<'_, Result<Option<MobileSwarmView>>> {
        Box::pin(async { Ok(None) })
    }
    fn fetch_swarm_worker_steps(
        &self,
        _host: String,
        _cascade_id: String,
        _member_id: String,
    ) -> BoxFuture<'_, Result<Vec<Value>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn stop_swarm_member(
        &self,
        _host: String,
        _cascade_id: String,
        _member_ref: String,
    ) -> BoxFuture<'_, Result<()>> {
        Box::pin(async { Err(anyhow::anyhow!("Swarm member stop is not supported")) })
    }
    fn list_extensions(&self) -> BoxFuture<'_, Result<Vec<MobileExtensionRecord>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn read_media_image(
        &self,
        _host: String,
        _path_or_uri: String,
        _max_bytes: usize,
    ) -> BoxFuture<'_, Result<Option<MediaImageBytes>>> {
        Box::pin(async { Ok(None) })
    }
    /// Phase 4: Returns host browser status, tabs, and control-lock state for mobile `screenStatus`.
    fn browser_screen_status(&self) -> BoxFuture<'_, Result<Value>> {
        Box::pin(async {
            Ok(json!({
                "available": false,
                "tabs": [],
            }))
        })
    }
    /// Phase 4: Subscribes the connected phone to a host browser tab's `LatestFrameSlot`
    /// emitting standard `BinaryPacket(MediaFrame)` frames.
    fn browser_screen_subscribe(
        &self,
        _tab_id: Option<String>,
        _max_width: u16,
        _max_fps: u8,
        _quality: u8,
    ) -> BoxFuture<'_, Result<Option<MobileScreenStreamHandle>>> {
        Box::pin(async { Ok(None) })
    }
    /// Phase 4: Forwards mobile touch/scroll/takeover/release input to the host browser engine.
    fn browser_screen_input(&self, _payload: Value) -> BoxFuture<'_, Result<Value>> {
        Box::pin(async { Err(anyhow::anyhow!("Browser screen input is not enabled on host")) })
    }
}

pub fn format_mobile_project_id(host: &str, host_label: &str, project_path: &str) -> String {
    let clean_path = project_path.trim().replace('\\', "/");
    if host == "local" || host.is_empty() {
        return clean_path;
    }
    let badge = host_label
        .trim()
        .chars()
        .map(|c| if c.is_whitespace() || c == '/' { '-' } else { c })
        .collect::<String>();
    let badge = if badge.is_empty() { host.to_owned() } else { badge };
    let trimmed = clean_path.trim_start_matches('/');
    format!("ssh://{badge}/{trimmed}")
}

pub fn encode_project_id(host: &str, project_path: &str) -> String {
    format_mobile_project_id(host, host, project_path)
}

pub fn decode_project_id(id: &str) -> Option<(&str, &str)> {
    id.split_once("::")
}

pub fn encode_session_id(host: &str, cascade_id: &str) -> String {
    format!("{host}::{cascade_id}")
}

pub fn decode_session_id(id: &str) -> Option<(&str, &str)> {
    if id.starts_with("draft::") || id.starts_with("draft-") {
        return None;
    }
    id.split_once("::")
}

#[derive(Debug, Clone)]
struct DraftSession {
    host: String,
    project_path: String,
    real_cascade_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct SessionPreferences {
    model: Option<String>,
    effort: Option<String>,
    permission: Option<String>,
    browser_session_auto_allow: bool,
}

struct ActiveMobileScreenStream {
    stop_tx: tokio::sync::watch::Sender<bool>,
    unsubscribe: Arc<dyn Fn() + Send + Sync>,
    slot: Arc<LatestFrameSlot>,
}

#[derive(Debug, Clone)]
struct PendingInteractionEntry {
    request_id: String,
    approval: PendingApproval,
}

#[derive(Debug, Clone)]
struct CachedQuota {
    fetched_at_ms: u64,
    summary: UserQuotaSummary,
}

#[derive(Debug, Clone)]
struct CachedSwarmWorker {
    step_count: Option<u32>,
    related_board_sig: (usize, u64),
    status: crate::swarm::MobileSwarmStatus,
    children: Vec<Value>,
    tool_uses: usize,
    activity: Option<String>,
    failure: Option<String>,
}

/// Ready-to-project Swarm view resolved for one session update.
#[derive(Debug, Default, Clone)]
pub struct SwarmProjection {
    pub workers: Vec<ProjectedSwarmWorker>,
    pub board_messages: Vec<crate::swarm::MobileSwarmMessage>,
    /// Offset (seconds, local - UTC) applied to timezone-less `board.jsonl` timestamps.
    pub board_tz_offset_secs: i64,
}

#[derive(Debug, Clone)]
pub struct ProjectedSwarmWorker {
    pub id: String,
    pub name: String,
    pub status: &'static str,
    pub is_running: bool,
    pub model: Option<String>,
    pub prompt: Option<String>,
    pub tool_uses: Option<usize>,
    pub activity: Option<String>,
    pub started_at_ms: Option<u64>,
    pub duration_ms: Option<u64>,
    pub result: Option<String>,
    pub summary: Option<String>,
    pub children: Vec<Value>,
}

struct FollowedSession {
    host: String,
    cascade_id: Option<String>,
    window: Option<usize>,
    /// Index of the first item currently held by the phone when `window` paging is used.
    from_index: usize,
    /// Monotonic version bumped whenever `handle_earlier` mutates the visible window so
    /// in-flight `refresh_followed_session` ticks do not clobber newly loaded history.
    window_generation: u64,
    last_sent_update: Option<Value>,
    last_visible_items: Vec<Value>,
    all_items: Vec<Value>,
    pending: Option<PendingInteractionEntry>,
    project_path: String,
    active_diffs: Vec<FileDiffItem>,
    worker_cache: HashMap<String, Arc<CachedSwarmWorker>>,
    worker_first_seen_ms: HashMap<String, u64>,
    force_fast_until_ms: u64,
    cancel_tx: tokio::sync::watch::Sender<bool>,
}

#[derive(Default)]
struct UnreadTracker {
    seeded: bool,
    prev_status: HashMap<String, SummaryStatusKind>,
    unread: HashSet<String>,
    has_active: bool,
}

/// Per-connected-phone session bridge handling BaoCode Link v2 RPCs and live updates.
pub struct MobileSessionBridge {
    backend: Arc<dyn MobileHostBackend>,
    device_info_fn: Arc<dyn Fn() -> Value + Send + Sync>,
    peer: LinkPeerHandle,
    on_activity: Option<SessionActivityCallback>,
    follows: Mutex<HashMap<String, FollowedSession>>,
    prefs: RwLock<HashMap<String, SessionPreferences>>,
    project_routes: RwLock<HashMap<String, (String, String)>>,
    known_swarm_sessions: RwLock<HashSet<String>>,
    drafts: RwLock<HashMap<String, DraftSession>>,
    real_to_draft: RwLock<HashMap<String, String>>,
    next_draft_seq: AtomicU64,
    run_tag: u64,
    kept_diffs: Mutex<HashMap<String, HashSet<String>>>,
    quota_cache: Mutex<HashMap<String, CachedQuota>>,
    media_image_cache: Mutex<MediaImageCacheMap>,
    taken_sends: Mutex<HashMap<String, Value>>,
    auto_approved_keys: Mutex<HashSet<String>>,
    active_screen_streams: Mutex<HashMap<u32, ActiveMobileScreenStream>>,
    unread_tracker: Mutex<UnreadTracker>,
    last_state_json: Mutex<Option<Value>>,
    stop_tx: tokio::sync::watch::Sender<bool>,
}

impl MobileSessionBridge {
    pub fn new(
        backend: Arc<dyn MobileHostBackend>,
        device_info_fn: Arc<dyn Fn() -> Value + Send + Sync>,
        peer: LinkPeerHandle,
    ) -> Arc<Self> {
        Self::new_with_activity(backend, device_info_fn, peer, None)
    }

    pub fn new_with_activity(
        backend: Arc<dyn MobileHostBackend>,
        device_info_fn: Arc<dyn Fn() -> Value + Send + Sync>,
        peer: LinkPeerHandle,
        on_activity: Option<SessionActivityCallback>,
    ) -> Arc<Self> {
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let bridge = Arc::new(Self {
            backend,
            device_info_fn,
            peer,
            on_activity,
            follows: Mutex::new(HashMap::new()),
            prefs: RwLock::new(HashMap::new()),
            project_routes: RwLock::new(HashMap::new()),
            known_swarm_sessions: RwLock::new(HashSet::new()),
            drafts: RwLock::new(HashMap::new()),
            real_to_draft: RwLock::new(HashMap::new()),
            next_draft_seq: AtomicU64::new(1),
            run_tag: now_epoch_ms(),
            kept_diffs: Mutex::new(HashMap::new()),
            quota_cache: Mutex::new(HashMap::new()),
            media_image_cache: Mutex::new(HashMap::new()),
            taken_sends: Mutex::new(HashMap::new()),
            auto_approved_keys: Mutex::new(HashSet::new()),
            active_screen_streams: Mutex::new(HashMap::new()),
            unread_tracker: Mutex::new(UnreadTracker::default()),
            last_state_json: Mutex::new(None),
            stop_tx,
        });
        Self::spawn_state_watcher(Arc::clone(&bridge), stop_rx);
        bridge
    }

    fn emit_activity(&self, event: SessionActivityEvent) {
        if let Some(ref cb) = self.on_activity {
            cb(event);
        }
    }

    pub async fn dispose(&self) {
        let _ = self.stop_tx.send(true);
        let mut follows = self.follows.lock().await;
        for (_, follow) in follows.drain() {
            let _ = follow.cancel_tx.send(true);
        }
        drop(follows);
        let mut streams = self.active_screen_streams.lock().await;
        for (_, stream) in streams.drain() {
            let _ = stream.stop_tx.send(true);
            stream.slot.close();
            (stream.unsubscribe)();
        }
    }

    fn spawn_state_watcher(bridge: Arc<Self>, mut stop_rx: tokio::sync::watch::Receiver<bool>) {
        tokio::spawn(async move {
            loop {
                let active = {
                    let has_active_conv = bridge.unread_tracker.lock().await.has_active;
                    if has_active_conv {
                        true
                    } else {
                        let now = now_epoch_ms();
                        bridge.follows.lock().await.values().any(|f| {
                            f.force_fast_until_ms > now
                                || f.last_sent_update
                                    .as_ref()
                                    .and_then(|u| u.get("live"))
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false)
                        })
                    }
                };
                let poll_ms = if active {
                    STATE_POLL_ACTIVE_MS
                } else {
                    STATE_POLL_IDLE_MS
                };
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(poll_ms)) => {
                        if *stop_rx.borrow() {
                            break;
                        }
                        if let Ok(state) = bridge.build_state_json().await {
                            let mut last = bridge.last_state_json.lock().await;
                            if last.as_ref() != Some(&state) {
                                *last = Some(state.clone());
                                drop(last);
                                bridge.peer.emit("state", Some(state));
                            }
                        }
                    }
                }
            }
        });
    }

    pub async fn emit_state_now(&self) {
        if let Ok(state) = self.build_state_json().await {
            let mut last = self.last_state_json.lock().await;
            if last.as_ref() != Some(&state) {
                *last = Some(state.clone());
                drop(last);
                self.peer.emit("state", Some(state));
            }
        }
    }

    pub async fn handle_rpc(
        self: &Arc<Self>,
        method: &str,
        params: Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        match method {
            "state" => {
                let state = self
                    .build_state_json()
                    .await
                    .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
                *self.last_state_json.lock().await = Some(state.clone());
                Ok(state)
            }
            "draft" => self.handle_draft(&params).await,
            "open" => self.handle_open(&params).await,
            "earlier" => self.handle_earlier(&params).await,
            "close" => self.handle_close(&params).await,
            "send" => self.handle_send(&params).await,
            "stop" => self.handle_stop(&params).await,
            "stopTask" => self.handle_stop_task(&params).await,
            "answer" => self.handle_answer(&params).await,
            "choose" => self.handle_choose(&params).await,
            "quota" => self.handle_quota(&params).await,
            "rename" => self.handle_rename(&params).await,
            "pin" => self.handle_pin(&params).await,
            "pinProject" => self.handle_pin_project(&params).await,
            "archive" => self.handle_archive(&params).await,
            "delete" => self.handle_delete(&params).await,
            "files" => self.handle_files(&params).await,
            "folder" => self.handle_folder(&params).await,
            "read" => self.handle_read(&params).await,
            "image" => self.handle_image(&params).await,
            "extensions" => self.handle_extensions().await,
            "keep" => self.handle_keep(&params).await,
            "undo" => self.handle_undo(&params).await,
            "screenStatus" => self.handle_screen_status().await,
            "screenStream" => self.handle_screen_stream(&params).await,
            "download" | "upload" | "uploadPieces" | "edit" | "rewindPlan"
            | "startPlan" | "polishPrompt" => Err(LinkRpcError::new(
                link_errors::UNSUPPORTED,
                format!("Method '{method}' is not enabled in AntiCode Mobile Link yet."),
            )),
            _ => Err(LinkRpcError::new(
                link_errors::UNKNOWN,
                format!("Unknown method '{method}'"),
            )),
        }
    }

    async fn resolve_project_route(
        &self,
        project_id: &str,
    ) -> std::result::Result<(String, String), LinkRpcError> {
        let trimmed = project_id.trim();
        if trimmed.is_empty() {
            return Err(LinkRpcError::new(link_errors::NOT_FOUND, "Missing project"));
        }
        if let Some(hit) = self.project_routes.read().await.get(trimmed).cloned() {
            return Ok(hit);
        }
        // Refresh project routes once if cache hasn't been populated yet
        let _ = self.build_state_json().await;
        if let Some(hit) = self.project_routes.read().await.get(trimmed).cloned() {
            return Ok(hit);
        }
        if let Some((host, path)) = decode_project_id(trimmed) {
            return Ok((host.to_owned(), path.to_owned()));
        }
        if !trimmed.starts_with("ssh://") {
            return Ok(("local".to_owned(), trimmed.to_owned()));
        }
        Err(LinkRpcError::new(
            link_errors::NOT_FOUND,
            format!("Unknown project '{trimmed}'"),
        ))
    }

    async fn resolve_session_target(
        &self,
        session_id: &str,
    ) -> std::result::Result<(String, Option<String>, Option<String>), LinkRpcError> {
        if let Some(draft) = self.drafts.read().await.get(session_id).cloned() {
            return Ok((draft.host, draft.real_cascade_id, Some(draft.project_path)));
        }
        if let Some((host, cascade_id)) = decode_session_id(session_id) {
            return Ok((host.to_owned(), Some(cascade_id.to_owned()), None));
        }
        Err(LinkRpcError::new(
            link_errors::NOT_FOUND,
            format!("Invalid session '{session_id}'"),
        ))
    }

    async fn build_state_json(&self) -> Result<Value> {
        let projects = self.backend.list_projects().await.unwrap_or_default();
        let conversations = self.backend.list_conversations().await.unwrap_or_default();
        let prefs = self.prefs.read().await;
        let defaults = self.backend.get_defaults().await.ok();
        let real_to_draft = self.real_to_draft.read().await.clone();

        let mut known_projects: HashSet<String> = HashSet::new();
        let mut next_routes: HashMap<String, (String, String)> = HashMap::new();
        let mut project_items = Vec::new();
        for p in &projects {
            let pid = format_mobile_project_id(&p.host, &p.host_label, &p.path);
            next_routes.insert(pid.clone(), (p.host.clone(), p.path.clone()));
            if !known_projects.insert(pid.clone()) {
                continue;
            }
            let mut obj = json!({
                "id": pid,
                "name": p.name,
                "path": p.path,
            });
            if p.pinned {
                obj["pinned"] = json!(true);
            }
            project_items.push(obj);
        }

        let open_real_sids: HashSet<String> = {
            let follows = self.follows.lock().await;
            follows
                .values()
                .filter_map(|f| {
                    f.cascade_id
                        .as_deref()
                        .map(|cid| encode_session_id(&f.host, cid))
                })
                .collect()
        };

        let mut sessions = Vec::new();
        let mut next_swarm_sessions = HashSet::new();
        let mut next_statuses: HashMap<String, SummaryStatusKind> = HashMap::new();
        let mut any_active = false;
        {
            let mut tracker = self.unread_tracker.lock().await;
            for c in conversations {
                if c.summary.archived {
                    continue;
                }
                let real_sid = encode_session_id(&c.host, &c.summary.cascade_id);
                if c.summary.swarm.is_some()
                    || c.summary.status.eq_ignore_ascii_case("background")
                    || c.summary.status.eq_ignore_ascii_case("standby")
                {
                    next_swarm_sessions.insert(real_sid.clone());
                }
                let eff_path = if c.project_path.is_empty() {
                    "standalone".to_owned()
                } else {
                    c.project_path.clone()
                };
                let pid = format_mobile_project_id(&c.host, &c.host_label, &eff_path);
                next_routes
                    .entry(pid.clone())
                    .or_insert_with(|| (c.host.clone(), eff_path.clone()));
                if !known_projects.contains(&pid) {
                    known_projects.insert(pid.clone());
                    let base_name = if eff_path == "standalone" {
                        "常规对话".to_owned()
                    } else {
                        path_basename(&eff_path)
                    };
                    project_items.push(json!({
                        "id": pid,
                        "name": base_name,
                        "path": eff_path,
                    }));
                }
                let phone_sid = real_to_draft
                    .get(&real_sid)
                    .cloned()
                    .unwrap_or_else(|| real_sid.clone());
                let updated_ms = c
                    .summary
                    .updated_at
                    .as_deref()
                    .or(c.summary.created_at.as_deref())
                    .and_then(parse_timestamp_ms)
                    .unwrap_or(0);
                let kind = classify_summary_status(&c.summary.status);
                if matches!(kind, SummaryStatusKind::Running | SummaryStatusKind::NeedsInput) {
                    any_active = true;
                }
                if open_real_sids.contains(&real_sid) {
                    tracker.unread.remove(&real_sid);
                } else if tracker.seeded {
                    let prev = tracker.prev_status.get(&real_sid).copied();
                    if kind == SummaryStatusKind::Idle
                        && matches!(
                            prev,
                            Some(SummaryStatusKind::Running | SummaryStatusKind::NeedsInput)
                        )
                    {
                        tracker.unread.insert(real_sid.clone());
                    } else if kind != SummaryStatusKind::Idle {
                        tracker.unread.remove(&real_sid);
                    }
                }
                next_statuses.insert(real_sid.clone(), kind);
                let is_unread = tracker.unread.contains(&real_sid);
                let status = map_summary_status(&c.summary.status);
                let pref = prefs.get(&phone_sid).or_else(|| prefs.get(&real_sid));
                let model = pref
                    .and_then(|p| p.model.clone())
                    .or_else(|| defaults.as_ref().map(|d| d.default_model.clone()))
                    .filter(|m| !m.is_empty());
                let permission = pref
                    .and_then(|p| p.permission.clone())
                    .or_else(|| {
                        defaults
                            .as_ref()
                            .map(|d| to_baocode_permission(&d.approval_policy).to_owned())
                    })
                    .filter(|p| !p.is_empty());
                let mut item = json!({
                    "id": phone_sid,
                    "project": pid,
                    "title": if c.summary.title.trim().is_empty() { "新对话" } else { c.summary.title.trim() },
                    "updated": updated_ms,
                    "status": status,
                    "unread": is_unread,
                    "pinned": c.summary.pinned,
                });
                if phone_sid != real_sid {
                    item["alias"] = json!(real_sid);
                }
                if let Some(m) = model {
                    item["model"] = json!(m);
                }
                if let Some(perm) = permission {
                    item["permission"] = json!(perm);
                }
                sessions.push((updated_ms, item));
            }
            tracker.unread.retain(|sid| next_statuses.contains_key(sid));
            tracker.prev_status = next_statuses;
            tracker.seeded = true;
            tracker.has_active = any_active;
        }

        {
            let mut routes_guard = self.project_routes.write().await;
            routes_guard.extend(next_routes);
        }
        {
            let mut swarm_guard = self.known_swarm_sessions.write().await;
            *swarm_guard = next_swarm_sessions;
        }

        sessions.sort_by_key(|entry| std::cmp::Reverse(entry.0));
        let session_items: Vec<Value> = sessions
            .into_iter()
            .take(MAX_SESSIONS_LISTED)
            .map(|(_, v)| v)
            .collect();

        Ok(json!({
            "device": (self.device_info_fn)(),
            "projects": project_items,
            "sessions": session_items,
        }))
    }

    async fn handle_draft(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let project_id = params
            .get("project")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing project"))?;
        let (host, project_path) = self.resolve_project_route(project_id).await?;
        let seq = self.next_draft_seq.fetch_add(1, Ordering::SeqCst);
        let draft_id = format!("draft-{}-{seq}", self.run_tag);
        self.drafts.write().await.insert(
            draft_id.clone(),
            DraftSession {
                host,
                project_path,
                real_cascade_id: None,
            },
        );
        Ok(json!({ "session": draft_id }))
    }

    async fn handle_open(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?
            .to_owned();
        let window = params
            .get("window")
            .and_then(Value::as_u64)
            .map(|n| (n as usize).clamp(10, 500));

        let (host, maybe_cascade, draft_project_path) =
            self.resolve_session_target(&session_id).await?;

        // Cancel previous follow if re-opened
        if let Some(prev) = self.follows.lock().await.remove(&session_id) {
            let _ = prev.cancel_tx.send(true);
        }

        // Unmaterialized draft session (New Chat before first send)
        let Some(cascade_id) = maybe_cascade else {
            let project_path = draft_project_path.unwrap_or_default();
            let (choices, selected_model) = self.build_choices_for(&host, &session_id).await;
            let quota = self
                .build_quota_for(&host, selected_model.as_deref(), false)
                .await;
            let mut update = json!({
                "session": session_id,
                "start": 0,
                "count": 0,
                "items": [],
                "live": false,
                "choices": choices,
                "changes": [],
            });
            if let Some(q) = quota {
                update["quota"] = q;
            }
            let (cancel_tx, _cancel_rx) = tokio::sync::watch::channel(false);
            self.follows.lock().await.insert(
                session_id,
                FollowedSession {
                    host,
                    cascade_id: None,
                    window,
                    from_index: 0,
                    window_generation: 0,
                    last_sent_update: Some(update.clone()),
                    last_visible_items: Vec::new(),
                    all_items: Vec::new(),
                    pending: None,
                    project_path,
                    active_diffs: Vec::new(),
                    worker_cache: HashMap::new(),
                    worker_first_seen_ms: HashMap::new(),
                    force_fast_until_ms: 0,
                    cancel_tx,
                },
            );
            return Ok(update);
        };

        let real_sid = encode_session_id(&host, &cascade_id);
        let was_unread = self.unread_tracker.lock().await.unread.remove(&real_sid);

        let snapshot = self
            .backend
            .fetch_trajectory(host.clone(), cascade_id.clone())
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

        let project_path = draft_project_path
            .filter(|s| !s.is_empty())
            .or_else(|| snapshot.workspace_paths.first().cloned())
            .unwrap_or_default();

        let empty_cache = HashMap::new();
        let empty_seen = HashMap::new();
        let built = self
            .build_session_update(
                &host,
                &session_id,
                &project_path,
                &snapshot,
                window,
                None,
                &empty_cache,
                &empty_seen,
            )
            .await;

        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        self.follows.lock().await.insert(
            session_id.clone(),
            FollowedSession {
                host: host.clone(),
                cascade_id: Some(cascade_id.clone()),
                window,
                from_index: built.from_index,
                window_generation: 0,
                last_sent_update: Some(built.update.clone()),
                last_visible_items: built.visible_items,
                all_items: built.all_items,
                pending: built.pending,
                project_path,
                active_diffs: built.active_diffs,
                worker_cache: built.worker_cache,
                worker_first_seen_ms: built.worker_first_seen_ms,
                force_fast_until_ms: 0,
                cancel_tx,
            },
        );

        Self::spawn_follow_loop(
            Arc::clone(self),
            session_id,
            host,
            cascade_id,
            cancel_rx,
        );

        if was_unread {
            let bridge = Arc::clone(self);
            tokio::spawn(async move {
                bridge.emit_state_now().await;
            });
        }

        Ok(built.update)
    }

    async fn handle_earlier(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let count = params
            .get("count")
            .and_then(Value::as_u64)
            .map(|n| (n as usize).clamp(1, 200))
            .unwrap_or(50);

        let mut follows = self.follows.lock().await;
        let follow = follows.get_mut(session_id).ok_or_else(|| {
            LinkRpcError::new(link_errors::NOT_FOUND, format!("Session {session_id} not open"))
        })?;
        let end = follow.from_index.min(follow.all_items.len());
        let new_from = end.saturating_sub(count);
        let slice = follow.all_items[new_from..end].to_vec();
        follow.from_index = new_from;
        follow.window_generation = follow.window_generation.wrapping_add(1);
        if !slice.is_empty() {
            let mut next_visible = Vec::with_capacity(slice.len() + follow.last_visible_items.len());
            next_visible.extend(slice.iter().cloned());
            next_visible.append(&mut follow.last_visible_items);
            follow.last_visible_items = next_visible;
            if let Some(ref mut last_update) = follow.last_sent_update {
                last_update["count"] = json!(follow.last_visible_items.len());
                last_update["items"] = json!(&follow.last_visible_items);
                last_update["earlier"] = json!(new_from > 0);
            }
        }
        Ok(json!({
            "items": slice,
            "earlier": new_from > 0,
        }))
    }

    async fn handle_close(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        if let Some(session_id) = params.get("session").and_then(Value::as_str)
            && let Some(prev) = self.follows.lock().await.remove(session_id)
        {
            let _ = prev.cancel_tx.send(true);
        }
        Ok(Value::Null)
    }

    async fn handle_send(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        // Deduplicate retries by client message id
        let dedupe_key = params
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|id| format!("{}/{id}", self.peer.remote_id));
        if let Some(ref key) = dedupe_key
            && let Some(prev) = self.taken_sends.lock().await.get(key).cloned()
        {
            return Ok(prev);
        }

        let text = params
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let images = parse_mobile_images(params.get("images"));
        if text.is_empty() && images.is_empty() {
            return Ok(Value::Null);
        }

        let raw_session = params.get("session").and_then(Value::as_str);
        let raw_project = params.get("project").and_then(Value::as_str);

        let (host, cascade_id, phone_session_id, is_new, project_path_for_follow) =
            if let Some(sid) = raw_session {
                let (h, maybe_cid, draft_proj) = self.resolve_session_target(sid).await?;
                if let Some(cid) = maybe_cid {
                    (h, cid, sid.to_owned(), false, draft_proj.unwrap_or_default())
                } else {
                    let project_path = draft_proj.unwrap_or_default();
                    let cid = self
                        .backend
                        .start_conversation(h.clone(), project_path.clone())
                        .await
                        .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
                    let real_sid = encode_session_id(&h, &cid);
                    if let Some(draft) = self.drafts.write().await.get_mut(sid) {
                        draft.real_cascade_id = Some(cid.clone());
                    }
                    self.real_to_draft
                        .write()
                        .await
                        .insert(real_sid.clone(), sid.to_owned());
                    self.emit_activity(SessionActivityEvent::DraftMapped {
                        real_session_id: real_sid,
                        draft_session_id: sid.to_owned(),
                    });
                    (h, cid, sid.to_owned(), true, project_path)
                }
            } else if let Some(pid) = raw_project {
                let (h, project_path) = self.resolve_project_route(pid).await?;
                let cid = self
                    .backend
                    .start_conversation(h.clone(), project_path.clone())
                    .await
                    .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
                let real_sid = encode_session_id(&h, &cid);
                (h, cid, real_sid, true, project_path)
            } else {
                return Err(LinkRpcError::new(
                    link_errors::NOT_FOUND,
                    "Missing session or project",
                ));
            };

        // If `now: true`, stop active turn before sending
        if params.get("now").and_then(Value::as_bool) == Some(true) && !is_new {
            let _ = self
                .backend
                .cancel_conversation(host.clone(), cascade_id.clone())
                .await;
        }

        let (model, effort) = self
            .resolve_send_model_and_effort(&host, &phone_session_id)
            .await?;
        let opts = SendOptions {
            effort,
            response_language: None,
            images,
            approval_policy: None,
        };
        self.backend
            .dispatch_message(host.clone(), cascade_id.clone(), model, text, opts)
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

        let real_sid = encode_session_id(&host, &cascade_id);
        {
            let mut tracker = self.unread_tracker.lock().await;
            tracker.unread.remove(&real_sid);
            tracker.has_active = true;
        }
        self.emit_activity(SessionActivityEvent::Dispatched {
            real_session_id: real_sid,
        });

        // Attach / wake follow loop so materialized draft or idle session streams immediately
        let fast_until = now_epoch_ms() + 8_000;
        let need_spawn_follow = {
            let mut follows = self.follows.lock().await;
            if let Some(f) = follows.get_mut(&phone_session_id) {
                f.force_fast_until_ms = fast_until;
                if f.cascade_id.is_none() {
                    f.cascade_id = Some(cascade_id.clone());
                    if !project_path_for_follow.is_empty() && f.project_path.is_empty() {
                        f.project_path = project_path_for_follow.clone();
                    }
                    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
                    let _ = f.cancel_tx.send(true);
                    f.cancel_tx = cancel_tx;
                    Some(cancel_rx)
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(cancel_rx) = need_spawn_follow {
            Self::spawn_follow_loop(
                Arc::clone(self),
                phone_session_id.clone(),
                host.clone(),
                cascade_id.clone(),
                cancel_rx,
            );
        }

        let result = json!({ "session": phone_session_id });
        if let Some(key) = dedupe_key {
            let mut taken = self.taken_sends.lock().await;
            if taken.len() > 200 {
                taken.clear();
            }
            taken.insert(key, result.clone());
        }

        let bridge = Arc::clone(self);
        let sid_clone = phone_session_id.clone();
        tokio::spawn(async move {
            bridge.emit_state_now().await;
            bridge
                .refresh_followed_session(&sid_clone, &host, &cascade_id)
                .await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            bridge
                .refresh_followed_session(&sid_clone, &host, &cascade_id)
                .await;
        });

        Ok(result)
    }

    async fn handle_stop(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        let Some(cascade_id) = maybe_cascade else {
            return Ok(Value::Null);
        };
        self.backend
            .cancel_conversation(host.clone(), cascade_id.clone())
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
        let real_sid = encode_session_id(&host, &cascade_id);
        {
            let mut tracker = self.unread_tracker.lock().await;
            tracker.unread.remove(&real_sid);
            tracker
                .prev_status
                .insert(real_sid.clone(), SummaryStatusKind::Canceled);
        }
        self.emit_activity(SessionActivityEvent::Canceled {
            real_session_id: real_sid,
        });
        self.refresh_followed_session(session_id, &host, &cascade_id)
            .await;
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn handle_stop_task(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let raw_ref = params
            .get("agent")
            .and_then(Value::as_str)
            .or_else(|| params.get("task").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing task or agent"))?;
        let member_ref = raw_ref
            .strip_prefix(SWARM_WORKER_ID_PREFIX)
            .unwrap_or(raw_ref)
            .trim_start_matches('@')
            .trim()
            .to_owned();
        if member_ref.is_empty() {
            return Err(LinkRpcError::new(
                link_errors::NOT_FOUND,
                "Invalid swarm worker reference",
            ));
        }
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        let Some(cascade_id) = maybe_cascade else {
            return Err(LinkRpcError::new(
                link_errors::NOT_FOUND,
                "Session has no active conversation",
            ));
        };
        self.backend
            .stop_swarm_member(host.clone(), cascade_id.clone(), member_ref)
            .await
            .map_err(|e| {
                let msg = format!("{e:#}");
                let lower = msg.to_ascii_lowercase();
                let code = if lower.contains("not found") || lower.contains("not an active swarm") {
                    link_errors::NOT_FOUND
                } else {
                    link_errors::FAILED
                };
                LinkRpcError::new(code, msg)
            })?;
        if let Some(f) = self.follows.lock().await.get_mut(session_id) {
            f.force_fast_until_ms = now_epoch_ms() + 8_000;
        }
        self.refresh_followed_session(session_id, &host, &cascade_id)
            .await;
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn handle_answer(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let request_id = params
            .get("request")
            .and_then(Value::as_str)
            .unwrap_or("");
        let answer = params
            .get("answer")
            .ok_or_else(|| LinkRpcError::new(link_errors::FAILED, "Missing answer"))?;
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        let Some(cascade_id) = maybe_cascade else {
            return Err(LinkRpcError::new(
                link_errors::NOT_FOUND,
                "No pending interaction",
            ));
        };

        let pending = {
            let follows = self.follows.lock().await;
            follows.get(session_id).and_then(|f| f.pending.clone())
        };
        let entry = match pending {
            Some(p) if request_id.is_empty() || p.request_id == request_id => p,
            _ => {
                let snapshot = self
                    .backend
                    .fetch_trajectory(host.clone(), cascade_id.clone())
                    .await
                    .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
                extract_pending_interaction(&snapshot).ok_or_else(|| {
                    LinkRpcError::new(link_errors::NOT_FOUND, "No pending interaction")
                })?
            }
        };

        let response = decode_mobile_answer_to_approval(&entry, answer)
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

        // Decision 2: if user allowed a browser approval with session-wide opt-in on mobile,
        // enable `browser_session_auto_allow` for this session under `auto_safe` / `acceptEdits`.
        let opt_in_browser_session = response.confirm
            && is_browser_approval_item(&entry.approval)
            && (answer
                .get("browserSessionAutoAllow")
                .and_then(Value::as_bool)
                == Some(true)
                || matches!(
                    answer.get("decision").and_then(Value::as_str),
                    Some("allowAlways" | "allowSession" | "always")
                ));
        if opt_in_browser_session {
            let mut prefs = self.prefs.write().await;
            prefs.entry(session_id.to_owned()).or_default().browser_session_auto_allow = true;
        }

        self.backend
            .respond_approval(host.clone(), cascade_id.clone(), response)
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

        let real_sid = encode_session_id(&host, &cascade_id);
        {
            let mut tracker = self.unread_tracker.lock().await;
            tracker.unread.remove(&real_sid);
            tracker.has_active = true;
        }
        self.emit_activity(SessionActivityEvent::Dispatched {
            real_session_id: real_sid,
        });

        if let Some(f) = self.follows.lock().await.get_mut(session_id) {
            f.force_fast_until_ms = now_epoch_ms() + 8_000;
        }
        self.refresh_followed_session(session_id, &host, &cascade_id)
            .await;
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn handle_choose(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let kind = params
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::FAILED, "Missing kind"))?;
        let option = params
            .get("option")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::FAILED, "Missing option"))?
            .trim()
            .to_owned();

        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        {
            let mut prefs = self.prefs.write().await;
            let entry = prefs.entry(session_id.to_owned()).or_default();
            match kind {
                "model" => entry.model = Some(option),
                "effort" => {
                    entry.effort = if option == "default" || option.is_empty() {
                        None
                    } else {
                        Some(option)
                    };
                }
                "permission" => {
                    let canonical = to_baocode_permission(&option);
                    entry.permission = Some(canonical.to_owned());
                }
                "mode" => {}
                _ => {
                    return Err(LinkRpcError::new(
                        link_errors::UNSUPPORTED,
                        format!("Unsupported choice kind: {kind}"),
                    ));
                }
            }
        }

        if let Some(cascade_id) = maybe_cascade {
            self.refresh_followed_session(session_id, &host, &cascade_id)
                .await;
        } else {
            self.emit_draft_update(&host, session_id, false).await;
        }
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn emit_draft_update(&self, host: &str, session_id: &str, force_quota: bool) {
        let (choices, selected_model) = self.build_choices_for(host, session_id).await;
        let quota = self
            .build_quota_for(host, selected_model.as_deref(), force_quota)
            .await;
        let mut update = json!({
            "session": session_id,
            "start": 0,
            "count": 0,
            "items": [],
            "live": false,
            "choices": choices,
            "changes": [],
        });
        if let Some(q) = quota {
            update["quota"] = q;
        }
        self.peer.emit("session", Some(update));
    }

    async fn handle_quota(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        if let Some(cascade_id) = maybe_cascade {
            let (_, selected_model) = self.build_choices_for(&host, session_id).await;
            let _ = self
                .build_quota_for(&host, selected_model.as_deref(), true)
                .await;
            self.refresh_followed_session(session_id, &host, &cascade_id)
                .await;
            return Ok(Value::Null);
        }
        self.emit_draft_update(&host, session_id, true).await;
        Ok(Value::Null)
    }

    async fn handle_rename(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let title = params
            .get("title")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::FAILED, "Missing title"))?
            .to_owned();
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        let Some(cascade_id) = maybe_cascade else {
            return Ok(Value::Null);
        };
        self.backend
            .update_conversation(
                host,
                cascade_id,
                chat::UpdateConversationInput {
                    title: Some(title),
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn handle_pin(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let pinned = params.get("pinned").and_then(Value::as_bool).unwrap_or(true);
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        let Some(cascade_id) = maybe_cascade else {
            return Ok(Value::Null);
        };
        self.backend
            .update_conversation(
                host,
                cascade_id,
                chat::UpdateConversationInput {
                    pinned: Some(pinned),
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn handle_pin_project(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let project_id = params
            .get("project")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing project"))?;
        let pinned = params.get("pinned").and_then(Value::as_bool).unwrap_or(true);
        let (host, project_path) = self.resolve_project_route(project_id).await?;
        self.backend
            .pin_project(host, project_path, pinned)
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn handle_archive(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        if let Some(cascade_id) = maybe_cascade {
            let real_sid = encode_session_id(&host, &cascade_id);
            self.backend
                .update_conversation(
                    host,
                    cascade_id,
                    chat::UpdateConversationInput {
                        archived: Some(true),
                        ..Default::default()
                    },
                )
                .await
                .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
            let mut tracker = self.unread_tracker.lock().await;
            tracker.unread.remove(&real_sid);
            tracker.prev_status.remove(&real_sid);
        } else {
            self.drafts.write().await.remove(session_id);
        }
        if let Some(prev) = self.follows.lock().await.remove(session_id) {
            let _ = prev.cancel_tx.send(true);
        }
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn handle_delete(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        if let Some(cascade_id) = maybe_cascade {
            let real_sid = encode_session_id(&host, &cascade_id);
            self.backend
                .delete_conversation(host, cascade_id)
                .await
                .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
            let mut tracker = self.unread_tracker.lock().await;
            tracker.unread.remove(&real_sid);
            tracker.prev_status.remove(&real_sid);
        } else {
            self.drafts.write().await.remove(session_id);
        }
        if let Some(prev) = self.follows.lock().await.remove(session_id) {
            let _ = prev.cancel_tx.send(true);
        }
        self.emit_state_now().await;
        Ok(Value::Null)
    }

    async fn handle_files(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let project_id = params
            .get("project")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing project"))?;
        let (host, project_path) = self.resolve_project_route(project_id).await?;

        let (paths, truncated) = self
            .backend
            .list_project_files(host.clone(), project_path.clone(), MAX_PROJECT_FILES)
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

        let changes = self.project_changes_map(&host, &project_path).await;
        let mut resp = json!({
            "paths": paths,
            "changes": changes,
        });
        if truncated {
            resp["truncated"] = json!(true);
        }
        Ok(resp)
    }

    async fn handle_folder(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let project_id = params
            .get("project")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing project"))?;
        let (host, project_path) = self.resolve_project_route(project_id).await?;
        let rel_path = params
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .trim_start_matches('/')
            .to_owned();

        let (folders, files) = self
            .backend
            .list_project_folder(host, project_path, rel_path)
            .await
            .map_err(|e| {
                let msg = format!("{e:#}");
                let code = if msg.contains("missingEntry") || msg.contains("not found") {
                    link_errors::NOT_FOUND
                } else {
                    link_errors::FAILED
                };
                LinkRpcError::new(code, msg)
            })?;
        Ok(json!({
            "folders": folders,
            "files": files,
        }))
    }

    async fn handle_read(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let project_id = params
            .get("project")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing project"))?;
        let (host, project_path) = self.resolve_project_route(project_id).await?;
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let rel_path = relative_to_project(&project_path, raw_path);
        if rel_path.is_empty() {
            return Err(LinkRpcError::new(link_errors::NOT_FOUND, "Missing path"));
        }

        let read_res = self
            .backend
            .read_project_file(host.clone(), project_path.clone(), rel_path.clone())
            .await
            .map_err(|e| {
                let msg = format!("{e:#}");
                let code = if msg.contains("missingEntry") || msg.contains("No such file") {
                    link_errors::NOT_FOUND
                } else {
                    link_errors::FAILED
                };
                LinkRpcError::new(code, msg)
            })?;

        match read_res {
            ProjectFileRead::Binary => Ok(json!({ "binary": true })),
            ProjectFileRead::TooLarge(size) => Ok(json!({ "tooLarge": true, "size": size })),
            ProjectFileRead::Text(text) => {
                if text.len() > MAX_MOBILE_FILE_BYTES {
                    return Ok(json!({ "tooLarge": true, "size": text.len() }));
                }
                let original = self
                    .find_original_for_project_path(&host, &project_path, &rel_path)
                    .await;
                let mut out = json!({ "text": text });
                if let Some(orig) = original {
                    out["original"] = json!(orig);
                }
                Ok(out)
            }
        }
    }

    async fn handle_image(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let project_id = params
            .get("project")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing project"))?;
        let (host, project_path) = self.resolve_project_route(project_id).await?;
        let raw_path = params
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let rel_path = relative_to_project(&project_path, raw_path);
        if rel_path.is_empty() {
            return Err(LinkRpcError::new(link_errors::NOT_FOUND, "Missing path"));
        }
        let Some(expected_mime) = image_mime_for_path(&rel_path) else {
            return Err(LinkRpcError::new("bad", format!("Not a picture: {rel_path}")));
        };

        let img_res = self
            .backend
            .read_project_image(host, project_path, rel_path, MAX_MOBILE_IMAGE_BYTES)
            .await
            .map_err(|e| {
                let msg = format!("{e:#}");
                let code = if msg.contains("missingEntry") {
                    link_errors::NOT_FOUND
                } else {
                    link_errors::FAILED
                };
                LinkRpcError::new(code, msg)
            })?;

        match img_res {
            ProjectImageRead::TooLarge(size) => Ok(json!({ "tooLarge": true, "size": size })),
            ProjectImageRead::Data { mime, bytes } => Ok(json!({
                "type": if mime.is_empty() { expected_mime.to_owned() } else { mime },
                "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            })),
        }
    }

    async fn handle_extensions(&self) -> std::result::Result<Value, LinkRpcError> {
        let records = self
            .backend
            .list_extensions()
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
        Ok(encode_mobile_extensions(&records))
    }

    async fn handle_keep(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let (host, maybe_cascade, _) = self.resolve_session_target(session_id).await?;
        let Some(cascade_id) = maybe_cascade else {
            return Ok(Value::Null);
        };
        let requested_paths = parse_optional_paths(params.get("paths"));

        let active_paths: Vec<String> = {
            let follows = self.follows.lock().await;
            follows
                .get(session_id)
                .map(|f| {
                    f.active_diffs
                        .iter()
                        .map(|d| relative_to_project(&f.project_path, &d.path))
                        .collect()
                })
                .unwrap_or_default()
        };

        {
            let mut kept = self.kept_diffs.lock().await;
            let set = kept.entry(session_id.to_owned()).or_default();
            match requested_paths {
                Some(paths) => {
                    for p in paths {
                        set.insert(normalize_rel_path(&p));
                    }
                }
                None => {
                    for p in active_paths {
                        set.insert(p);
                    }
                }
            }
        }

        self.refresh_followed_session(session_id, &host, &cascade_id)
            .await;
        Ok(Value::Null)
    }

    async fn handle_undo(
        self: &Arc<Self>,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let session_id = params
            .get("session")
            .and_then(Value::as_str)
            .ok_or_else(|| LinkRpcError::new(link_errors::NOT_FOUND, "Missing session"))?;
        let (host, maybe_cascade, draft_proj) = self.resolve_session_target(session_id).await?;
        let Some(cascade_id) = maybe_cascade else {
            return Ok(Value::Null);
        };
        let requested_paths = parse_optional_paths(params.get("paths"));

        let mut project_path = {
            let follows = self.follows.lock().await;
            follows
                .get(session_id)
                .map(|f| f.project_path.clone())
                .unwrap_or_default()
        };
        if project_path.is_empty()
            && let Some(dp) = draft_proj
        {
            project_path = dp;
        }
        if project_path.is_empty()
            && let Ok(snap) = self
                .backend
                .fetch_trajectory(host.clone(), cascade_id.clone())
                .await
        {
            project_path = snap.workspace_paths.first().cloned().unwrap_or_default();
        }
        if project_path.is_empty() {
            return Err(LinkRpcError::new(
                link_errors::NOT_FOUND,
                "Session has no associated project root.",
            ));
        }

        let normalized_paths = requested_paths.map(|list| {
            list.into_iter()
                .map(|p| relative_to_project(&project_path, &p))
                .collect::<Vec<_>>()
        });

        self.backend
            .undo_diffs(
                host.clone(),
                cascade_id.clone(),
                project_path,
                normalized_paths.clone(),
            )
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

        {
            let mut kept = self.kept_diffs.lock().await;
            if let Some(set) = kept.get_mut(session_id) {
                match normalized_paths {
                    Some(paths) => {
                        for p in paths {
                            set.remove(&p);
                        }
                    }
                    None => set.clear(),
                }
            }
        }

        self.refresh_followed_session(session_id, &host, &cascade_id)
            .await;
        Ok(Value::Null)
    }

    async fn project_changes_map(&self, host: &str, project_path: &str) -> Map<String, Value> {
        let mut out = Map::new();
        let kept_guard = self.kept_diffs.lock().await;
        let follows = self.follows.lock().await;
        for (sid, follow) in follows.iter() {
            if follow.host != host || !same_project_path(&follow.project_path, project_path) {
                continue;
            }
            let kept = kept_guard.get(sid);
            for d in &follow.active_diffs {
                let rel = relative_to_project(project_path, &d.path);
                if kept.is_some_and(|set| set.contains(&rel)) {
                    continue;
                }
                let kind = if d.original_content.is_empty() {
                    "added"
                } else {
                    "modified"
                };
                out.insert(rel, json!(kind));
            }
        }
        out
    }

    async fn find_original_for_project_path(
        &self,
        host: &str,
        project_path: &str,
        rel_path: &str,
    ) -> Option<String> {
        let target = normalize_rel_path(rel_path);
        let kept_guard = self.kept_diffs.lock().await;
        let follows = self.follows.lock().await;
        for (sid, follow) in follows.iter() {
            if follow.host != host || !same_project_path(&follow.project_path, project_path) {
                continue;
            }
            let kept = kept_guard.get(sid);
            for d in &follow.active_diffs {
                let rel = relative_to_project(project_path, &d.path);
                if rel == target && !kept.is_some_and(|set| set.contains(&rel)) {
                    return Some(d.original_content.clone());
                }
            }
        }
        None
    }

    async fn resolve_send_model_and_effort(
        &self,
        host: &str,
        session_id: &str,
    ) -> std::result::Result<(String, Option<String>), LinkRpcError> {
        let defaults = self.backend.get_defaults().await.ok();
        let pref = self.prefs.read().await.get(session_id).cloned();
        let models = self.backend.list_models(host.to_owned()).await.unwrap_or_default();

        if let Some(resolved) = resolve_mobile_model_and_effort(
            &models,
            pref.as_ref().and_then(|p| p.model.as_deref()),
            pref.as_ref().and_then(|p| p.effort.as_deref()),
            defaults.as_ref().map(|d| d.default_model.as_str()),
            defaults.as_ref().map(|d| d.default_effort.as_str()),
        ) {
            return Ok((resolved.actual_model_id, Some(resolved.selected_effort)));
        }

        let model = pick_catalog_model(
            &models,
            pref.as_ref().and_then(|p| p.model.as_deref()),
            defaults.as_ref().map(|d| d.default_model.as_str()),
        )
        .ok_or_else(|| LinkRpcError::new(link_errors::FAILED, "No model available on host"))?;

        let effort = pref
            .and_then(|p| p.effort)
            .or_else(|| {
                defaults
                    .map(|d| d.default_effort)
                    .filter(|e| !e.is_empty() && e != "default")
            });
        Ok((model, effort))
    }

    async fn build_choices_for(&self, host: &str, session_id: &str) -> (Vec<Value>, Option<String>) {
        let defaults = self.backend.get_defaults().await.ok();
        let pref = self.prefs.read().await.get(session_id).cloned();
        let models = self.backend.list_models(host.to_owned()).await.unwrap_or_default();

        let (choices, actual_model) = build_mobile_choices_from_catalog(
            &models,
            pref.as_ref(),
            defaults.as_ref(),
        );
        (choices, actual_model)
    }

    async fn build_quota_for(
        &self,
        host: &str,
        selected_model_id: Option<&str>,
        force_refresh: bool,
    ) -> Option<Value> {
        let now = now_epoch_ms();
        let summary = if !force_refresh {
            let cache = self.quota_cache.lock().await;
            cache
                .get(host)
                .filter(|c| now.saturating_sub(c.fetched_at_ms) < QUOTA_CACHE_TTL_MS)
                .map(|c| (c.fetched_at_ms, c.summary.clone()))
        } else {
            None
        };

        let (fetched_at_ms, summary) = match summary {
            Some(hit) => hit,
            None => {
                let fresh = self.backend.get_quota(host.to_owned()).await.ok()?;
                self.quota_cache.lock().await.insert(
                    host.to_owned(),
                    CachedQuota {
                        fetched_at_ms: now,
                        summary: fresh.clone(),
                    },
                );
                (now, fresh)
            }
        };

        let models = self.backend.list_models(host.to_owned()).await.unwrap_or_default();
        let selected_label = selected_model_id
            .and_then(|id| models.iter().find(|m| m.id == id).map(|m| m.label.as_str()));
        Some(encode_mobile_quota(
            &summary,
            selected_model_id,
            selected_label,
            fetched_at_ms,
        ))
    }
}

struct BuiltSessionUpdate {
    update: Value,
    visible_items: Vec<Value>,
    all_items: Vec<Value>,
    from_index: usize,
    pending: Option<PendingInteractionEntry>,
    active_diffs: Vec<FileDiffItem>,
    worker_cache: HashMap<String, Arc<CachedSwarmWorker>>,
    worker_first_seen_ms: HashMap<String, u64>,
}

async fn join_all_boxed<T>(futs: Vec<BoxFuture<'_, T>>) -> Vec<T> {
    if futs.is_empty() {
        return Vec::new();
    }
    let mut pinned = futs;
    let mut done: Vec<Option<T>> = (0..pinned.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut all_ready = true;
        for (idx, fut) in pinned.iter_mut().enumerate() {
            if done[idx].is_some() {
                continue;
            }
            match fut.as_mut().poll(cx) {
                std::task::Poll::Ready(val) => done[idx] = Some(val),
                std::task::Poll::Pending => all_ready = false,
            }
        }
        if all_ready {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    })
    .await;
    done.into_iter().flatten().collect()
}

impl MobileSessionBridge {
    async fn resolve_swarm_projection(
        &self,
        host: &str,
        cascade_id: &str,
        project_path: &str,
        snapshot: &RawTrajectorySnapshot,
        prev_cache: &HashMap<String, Arc<CachedSwarmWorker>>,
        prev_first_seen: &HashMap<String, u64>,
    ) -> (
        Option<SwarmProjection>,
        HashMap<String, Arc<CachedSwarmWorker>>,
        HashMap<String, u64>,
    ) {
        let real_sid = encode_session_id(host, cascade_id);
        let known_from_summary = self.known_swarm_sessions.read().await.contains(&real_sid);
        if !session_has_swarm_hint(&snapshot.steps, known_from_summary) {
            return (None, HashMap::new(), HashMap::new());
        }

        let fetched = self
            .backend
            .fetch_swarm_view(host.to_owned(), cascade_id.to_owned())
            .await
            .ok()
            .flatten();

        let (mut swarm_snap, preloaded_steps) = match fetched {
            Some(view) => (view.snapshot, view.worker_steps),
            None => {
                // Graceful fallback to pure coordinator steps if backend did not return a view
                let synthetic_traj = json!({
                    "status": snapshot.status,
                    "trajectory": { "steps": snapshot.steps }
                });
                let Some(fallback) = crate::swarm::build_mobile_snapshot(
                    cascade_id,
                    Some(&synthetic_traj),
                    &crate::remote::SwarmDiskState::default(),
                    None,
                ) else {
                    return (None, HashMap::new(), HashMap::new());
                };
                (fallback, HashMap::new())
            }
        };

        // Enrich with coordinator steps metadata (full briefs / title / trajectory reads) if missing
        let synthetic_traj = json!({
            "status": snapshot.status,
            "trajectory": { "steps": snapshot.steps }
        });
        if let Some(traj_snap) = crate::swarm::build_mobile_snapshot(
            cascade_id,
            Some(&synthetic_traj),
            &crate::remote::SwarmDiskState::default(),
            None,
        ) {
            merge_coordinator_fallback_into_snapshot(&mut swarm_snap, traj_snap);
        }

        let board_tz_offset_secs =
            estimate_board_tz_offset_secs(&swarm_snap.members, &swarm_snap.messages);
        let model_catalog = self
            .backend
            .list_models(host.to_owned())
            .await
            .unwrap_or_default();

        let workers_meta: Vec<&crate::swarm::MobileSwarmMember> = swarm_snap
            .members
            .iter()
            .filter(|m| !m.is_coordinator && !m.name.trim().is_empty())
            .collect();

        let canonical_by_lower: HashMap<String, String> = swarm_snap
            .members
            .iter()
            .map(|m| (m.name.to_ascii_lowercase(), m.name.clone()))
            .collect();

        // Compute per-worker board signatures and decide which workers need fresh step fetches.
        let mut board_sigs: HashMap<String, (usize, u64)> = HashMap::new();
        let mut to_fetch_indices: Vec<usize> = Vec::new();
        for (idx, member) in workers_meta.iter().enumerate() {
            let sig = worker_related_board_sig(&swarm_snap.messages, &member.name);
            let cache_key = worker_cache_key(member);
            board_sigs.insert(cache_key.clone(), sig);

            if !member.id.is_empty() && preloaded_steps.contains_key(&member.id) {
                continue;
            }
            if !member.status.is_active()
                && let Some(cached) = prev_cache.get(&cache_key)
                && cached.related_board_sig == sig
                && cached.status == member.status
                && (member.status == crate::swarm::MobileSwarmStatus::Killed
                    || (member.step_count.is_some() && cached.step_count == member.step_count))
            {
                continue;
            }
            if !member.id.is_empty() {
                to_fetch_indices.push(idx);
            }
        }

        // Bounded concurrency + per-worker timeout; preserve Err vs Ok so transient failures never poison cache.
        let fetched_results: HashMap<usize, Option<Vec<Value>>> = if to_fetch_indices.is_empty() {
            HashMap::new()
        } else {
            let sem = Arc::new(Semaphore::new(MAX_SWARM_FETCH_CONCURRENCY));
            let futs: Vec<BoxFuture<'_, (usize, Option<Vec<Value>>)>> = to_fetch_indices
                .into_iter()
                .map(|idx| {
                    let member_id = workers_meta[idx].id.clone();
                    let h = host.to_owned();
                    let cid = cascade_id.to_owned();
                    let backend = Arc::clone(&self.backend);
                    let sem = Arc::clone(&sem);
                    Box::pin(async move {
                        let Ok(_permit) = sem.acquire_owned().await else {
                            return (idx, None);
                        };
                        let fetched = tokio::time::timeout(
                            SWARM_WORKER_FETCH_TIMEOUT,
                            backend.fetch_swarm_worker_steps(h, cid, member_id),
                        )
                        .await;
                        match fetched {
                            Ok(Ok(steps)) => (idx, Some(steps)),
                            _ => (idx, None),
                        }
                    }) as BoxFuture<'_, (usize, Option<Vec<Value>>)>
                })
                .collect();
            join_all_boxed(futs).await.into_iter().collect()
        };

        let mut next_cache: HashMap<String, Arc<CachedSwarmWorker>> = HashMap::new();
        let mut next_first_seen: HashMap<String, u64> = HashMap::new();
        let mut projected_workers = Vec::with_capacity(workers_meta.len());
        let now_ms = now_epoch_ms();

        for (idx, member) in workers_meta.iter().enumerate() {
            let cache_key = worker_cache_key(member);
            let sig = board_sigs.get(&cache_key).copied().unwrap_or((0, 0));
            let is_active = member.status.is_active();
            let is_killed = member.status == crate::swarm::MobileSwarmStatus::Killed;

            let own_posts: Vec<&crate::swarm::MobileSwarmMessage> = swarm_snap
                .messages
                .iter()
                .filter(|msg| {
                    !msg.is_brief
                        && msg.agent.eq_ignore_ascii_case(&member.name)
                        && !msg.text.trim().is_empty()
                })
                .collect();

            let fresh_steps: Option<&[Value]> = preloaded_steps
                .get(&member.id)
                .map(Vec::as_slice)
                .or_else(|| {
                    fetched_results
                        .get(&idx)
                        .and_then(|res| res.as_deref())
                });
            let fetch_failed = fetched_results.get(&idx).is_some_and(Option::is_none);

            let (children, tool_uses, activity, failure) = if let Some(raw_steps) = fresh_steps {
                let (children, tool_uses, activity, failure) = build_worker_children_and_stats(
                    member,
                    raw_steps,
                    &swarm_snap.messages,
                    &own_posts,
                    project_path,
                    board_tz_offset_secs,
                    &canonical_by_lower,
                );
                // Only cache when we have a reliable invalidation key (step_count or permanent Killed)
                if member.step_count.is_some() || is_killed {
                    let entry = Arc::new(CachedSwarmWorker {
                        step_count: member.step_count,
                        related_board_sig: sig,
                        status: member.status,
                        children: children.clone(),
                        tool_uses,
                        activity: activity.clone(),
                        failure: failure.clone(),
                    });
                    next_cache.insert(cache_key, entry);
                }
                (children, tool_uses, activity, failure)
            } else if let Some(cached) = prev_cache.get(&cache_key) {
                // Either cache hit OR transient fetch error: keep previous good cache intact (never poison).
                next_cache.insert(cache_key, Arc::clone(cached));
                (
                    cached.children.clone(),
                    cached.tool_uses,
                    cached.activity.clone(),
                    cached.failure.clone(),
                )
            } else {
                let (children, tool_uses, activity, failure) = build_worker_children_and_stats(
                    member,
                    &[],
                    &swarm_snap.messages,
                    &own_posts,
                    project_path,
                    board_tz_offset_secs,
                    &canonical_by_lower,
                );
                // Do not poison cache after a failed fetch; cache only when worker has no conversation_id
                if !fetch_failed && member.id.is_empty() && (member.step_count.is_some() || is_killed)
                {
                    next_cache.insert(
                        cache_key,
                        Arc::new(CachedSwarmWorker {
                            step_count: member.step_count,
                            related_board_sig: sig,
                            status: member.status,
                            children: children.clone(),
                            tool_uses,
                            activity: activity.clone(),
                            failure: failure.clone(),
                        }),
                    );
                }
                (children, tool_uses, activity, failure)
            };

            let status_str = if is_active {
                "running"
            } else if failure.is_some() && !is_killed {
                "failed"
            } else {
                "succeeded"
            };

            let latest_post = own_posts.last().map(|p| p.text.trim().to_owned());
            let result = match status_str {
                "failed" => failure.clone().or(latest_post),
                "succeeded" => latest_post,
                _ => None,
            };

            let started_at_ms = member
                .started_at
                .as_deref()
                .and_then(|raw| parse_timestamp_ms_with_naive_offset(raw, board_tz_offset_secs))
                .or_else(|| {
                    if let Some(&seen) = prev_first_seen.get(&member.name) {
                        Some(seen)
                    } else if is_active {
                        Some(now_ms)
                    } else {
                        None
                    }
                })
                .map(|ts| ts.min(now_ms));

            if let Some(ts) = started_at_ms
                && next_first_seen.len() < MAX_SWARM_WORKER_CACHE_ENTRIES * 2
            {
                next_first_seen.insert(member.name.clone(), ts);
            }

            let duration_ms = if is_active {
                None
            } else if let Some(start_ms) = started_at_ms {
                let end_ms = member
                    .updated_at
                    .as_deref()
                    .and_then(|raw| parse_timestamp_ms_with_naive_offset(raw, board_tz_offset_secs))
                    .or_else(|| {
                        own_posts
                            .last()
                            .and_then(|p| p.time.as_deref())
                            .and_then(|raw| {
                                parse_timestamp_ms_with_naive_offset(raw, board_tz_offset_secs)
                            })
                    });
                end_ms.filter(|&e| e >= start_ms).map(|e| e - start_ms)
            } else {
                None
            };

            let summary = activity
                .clone()
                .or_else(|| member.last_post_preview.clone())
                .or_else(|| {
                    member
                        .brief
                        .as_deref()
                        .and_then(|b| first_non_empty_line(b, 100))
                });

            projected_workers.push(ProjectedSwarmWorker {
                id: format!("{SWARM_WORKER_ID_PREFIX}{}", member.name),
                name: member.name.clone(),
                status: status_str,
                is_running: is_active,
                model: member
                    .model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|raw| friendly_model_display_name(raw, &model_catalog)),
                prompt: member.brief.clone().filter(|s| !s.trim().is_empty()),
                tool_uses: (tool_uses > 0).then_some(tool_uses),
                activity: is_active.then_some(activity).flatten(),
                started_at_ms,
                duration_ms,
                result: result.map(|r| truncate_chars(&r, MAX_TOOL_OUTPUT_CHARS)),
                summary,
                children,
            });
        }

        // Enforce cache capacity cap (evict Killed entries first, then oldest arbitrary keys)
        if next_cache.len() > MAX_SWARM_WORKER_CACHE_ENTRIES {
            let mut evict_keys: Vec<String> = next_cache
                .iter()
                .filter(|(_, v)| v.status == crate::swarm::MobileSwarmStatus::Killed)
                .map(|(k, _)| k.clone())
                .collect();
            evict_keys.sort();
            for key in evict_keys {
                if next_cache.len() <= MAX_SWARM_WORKER_CACHE_ENTRIES {
                    break;
                }
                next_cache.remove(&key);
            }
            if next_cache.len() > MAX_SWARM_WORKER_CACHE_ENTRIES {
                let mut rest_keys: Vec<String> = next_cache.keys().cloned().collect();
                rest_keys.sort();
                for key in rest_keys {
                    if next_cache.len() <= MAX_SWARM_WORKER_CACHE_ENTRIES {
                        break;
                    }
                    next_cache.remove(&key);
                }
            }
        }

        let projection = SwarmProjection {
            workers: projected_workers,
            board_messages: swarm_snap.messages,
            board_tz_offset_secs,
        };
        (Some(projection), next_cache, next_first_seen)
    }

    #[allow(clippy::too_many_arguments)]
    async fn build_session_update(
        &self,
        host: &str,
        session_id: &str,
        project_path: &str,
        snapshot: &RawTrajectorySnapshot,
        window: Option<usize>,
        existing_from: Option<usize>,
        prev_worker_cache: &HashMap<String, Arc<CachedSwarmWorker>>,
        prev_first_seen: &HashMap<String, u64>,
    ) -> BuiltSessionUpdate {
        let coordinator_live = is_live_status(&snapshot.status);
        let (swarm_projection, worker_cache, worker_first_seen_ms) = self
            .resolve_swarm_projection(
                host,
                &snapshot.cascade_id,
                project_path,
                snapshot,
                prev_worker_cache,
                prev_first_seen,
            )
            .await;

        let tasks: Vec<Value> = swarm_projection
            .as_ref()
            .map(encode_swarm_tasks)
            .unwrap_or_default();
        let live = coordinator_live || !tasks.is_empty();

        let user_images = self.resolve_history_user_images(host, &snapshot.steps).await;
        let all_items = steps_to_mobile_items_inner(
            &snapshot.steps,
            project_path,
            coordinator_live,
            swarm_projection.as_ref(),
            false,
            Some(&user_images),
        );
        let total = all_items.len();

        let (from_index, visible_items, earlier) = match window {
            Some(win) => {
                let from = match existing_from {
                    Some(prev) => prev.min(total),
                    None => total.saturating_sub(win),
                };
                (from, all_items[from..].to_vec(), Some(from > 0))
            }
            None => (0, all_items.clone(), None),
        };

        let pending = extract_pending_interaction(snapshot);
        let interaction = pending.as_ref().map(encode_pending_interaction);

        let (choices, selected_model) = self.build_choices_for(host, session_id).await;
        let quota = self
            .build_quota_for(host, selected_model.as_deref(), false)
            .await;

        let raw_diffs = if !project_path.is_empty() {
            self.backend
                .get_diffs(
                    host.to_owned(),
                    snapshot.cascade_id.clone(),
                    project_path.to_owned(),
                )
                .await
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let kept_set = self.kept_diffs.lock().await.get(session_id).cloned();
        let active_diffs: Vec<FileDiffItem> = raw_diffs
            .into_iter()
            .filter(|d| {
                let rel = relative_to_project(project_path, &d.path);
                !kept_set.as_ref().is_some_and(|set| set.contains(&rel))
            })
            .collect();

        let changes: Vec<Value> = active_diffs
            .iter()
            .map(|d| {
                json!({
                    "path": relative_to_project(project_path, &d.path),
                    "added": d.additions,
                    "removed": d.deletions,
                })
            })
            .collect();

        let context = extract_mobile_context(&snapshot.steps);

        let mut update = json!({
            "session": session_id,
            "start": 0,
            "count": visible_items.len(),
            "items": visible_items,
            "live": live,
            "choices": choices,
            "changes": changes,
        });
        if !tasks.is_empty() {
            update["tasks"] = json!(tasks);
        }
        if let Some(inter) = interaction {
            update["interaction"] = inter;
        }
        if let Some(has_earlier) = earlier {
            update["earlier"] = json!(has_earlier);
        }
        if let Some(ctx) = context {
            update["context"] = ctx;
        }
        if let Some(q) = quota {
            update["quota"] = q;
        }
        BuiltSessionUpdate {
            update,
            visible_items,
            all_items,
            from_index,
            pending,
            active_diffs,
            worker_cache,
            worker_first_seen_ms,
        }
    }

    async fn resolve_history_user_images(
        &self,
        host: &str,
        steps: &[Value],
    ) -> HashMap<usize, Vec<Value>> {
        let mut out: HashMap<usize, Vec<Value>> = HashMap::new();
        let mut total_budget_bytes: usize = 0;

        // Walk newest-to-oldest so recent messages always get priority inside the session image budget.
        for (idx, step) in steps.iter().enumerate().rev() {
            if step.get("userInput").is_none() {
                continue;
            }
            let history_imgs = chat::user_input_images(step);
            if history_imgs.is_empty() {
                continue;
            }
            let text = extract_user_text_from_step(step);
            let ref_numbers = extract_image_ref_numbers(&text);
            let mut encoded_list = Vec::with_capacity(history_imgs.len());

            for (pos, img) in history_imgs.iter().enumerate() {
                if total_budget_bytes >= MAX_SESSION_HISTORY_IMAGE_BYTES {
                    break;
                }
                let resolved_pair: Option<(String, String)> =
                    if let Some(pair) = extract_data_url_mime_and_b64(&img.data_url) {
                        Some(pair)
                    } else if let Some(ref media_path) = img.path {
                        let cache_key = (host.to_owned(), media_path.clone());
                        let cached = self.media_image_cache.lock().await.get(&cache_key).cloned();
                        match cached {
                            Some(hit) => hit,
                            None => {
                                let fetched = self
                                    .backend
                                    .read_media_image(
                                        host.to_owned(),
                                        media_path.clone(),
                                        MAX_HISTORY_USER_IMAGE_BYTES,
                                    )
                                    .await
                                    .ok()
                                    .flatten()
                                    .and_then(|(mime, bytes)| {
                                        if bytes.is_empty() || bytes.len() > MAX_HISTORY_USER_IMAGE_BYTES {
                                            return None;
                                        }
                                        let effective_mime = if mime.trim().is_empty() {
                                            img.mime_type.clone()
                                        } else {
                                            mime
                                        };
                                        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                                        Some((effective_mime, b64))
                                    });
                                let mut cache = self.media_image_cache.lock().await;
                                if cache.len() >= MAX_MEDIA_IMAGE_CACHE_ENTRIES {
                                    cache.clear();
                                }
                                cache.insert(cache_key, fetched.clone());
                                fetched
                            }
                        }
                    } else {
                        None
                    };

                if let Some((mime, b64)) = resolved_pair {
                    let approx_bytes = b64.len() * 3 / 4;
                    if approx_bytes > MAX_HISTORY_USER_IMAGE_BYTES
                        || total_budget_bytes + approx_bytes > MAX_SESSION_HISTORY_IMAGE_BYTES
                    {
                        continue;
                    }
                    total_budget_bytes += approx_bytes;
                    let num = align_image_number(img.index, pos, history_imgs.len(), &ref_numbers);
                    encoded_list.push(encode_mobile_user_image(&mime, &b64, &img.name, num));
                }
            }

            if !encoded_list.is_empty() {
                out.insert(idx, encoded_list);
            }
        }
        out
    }

    async fn handle_screen_status(&self) -> std::result::Result<Value, LinkRpcError> {
        self.backend
            .browser_screen_status()
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))
    }

    async fn handle_screen_stream(
        &self,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let action = params
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("start")
            .trim()
            .to_ascii_lowercase();

        if action == "stop" || params.get("stop").and_then(Value::as_bool) == Some(true) {
            let target_id = params
                .get("streamId")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok());
            let mut streams = self.active_screen_streams.lock().await;
            if let Some(sid) = target_id {
                if let Some(active) = streams.remove(&sid) {
                    let _ = active.stop_tx.send(true);
                    active.slot.close();
                    (active.unsubscribe)();
                }
            } else {
                for (_, active) in streams.drain() {
                    let _ = active.stop_tx.send(true);
                    active.slot.close();
                    (active.unsubscribe)();
                }
            }
            return Ok(json!({ "stopped": true }));
        }

        if action == "input" {
            let payload = params
                .get("input")
                .cloned()
                .unwrap_or_else(|| Value::Object(params.clone()));
            return self
                .backend
                .browser_screen_input(payload)
                .await
                .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")));
        }

        let tab_id = params
            .get("tabId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let max_width = params
            .get("maxWidth")
            .and_then(Value::as_u64)
            .map(|v| (v.min(u16::MAX as u64) as u16).clamp(240, 1280))
            .unwrap_or(480);
        let max_fps = params
            .get("fps")
            .and_then(Value::as_u64)
            .map(|v| (v.min(u8::MAX as u64) as u8).clamp(1, 20))
            .unwrap_or(8);
        let quality = params
            .get("quality")
            .and_then(Value::as_u64)
            .map(|v| (v.min(u8::MAX as u64) as u8).clamp(30, 85))
            .unwrap_or(55);

        let handle = self
            .backend
            .browser_screen_subscribe(tab_id, max_width, max_fps, quality)
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?
            .ok_or_else(|| {
                LinkRpcError::new(
                    link_errors::UNSUPPORTED,
                    "宿主机浏览器内核尚未就绪或未打开标签页。",
                )
            })?;

        let mut uni_send = self.peer.open_uni().await.map_err(|e| {
            handle.slot.close();
            (handle.unsubscribe)();
            LinkRpcError::new(
                link_errors::FAILED,
                format!("无法开启手机画面 QUIC 单向流：{e:#}"),
            )
        })?;

        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        let stream_id = handle.stream_id;
        let slot = Arc::clone(&handle.slot);
        let unsubscribe = Arc::clone(&handle.unsubscribe);

        {
            let mut streams = self.active_screen_streams.lock().await;
            if let Some(prev) = streams.insert(
                stream_id,
                ActiveMobileScreenStream {
                    stop_tx,
                    unsubscribe: Arc::clone(&unsubscribe),
                    slot: Arc::clone(&slot),
                },
            ) {
                let _ = prev.stop_tx.send(true);
                prev.slot.close();
                (prev.unsubscribe)();
            }
        }

        // Pump `BinaryPacket(MediaFrame)` directly over the unidirectional QUIC stream with
        // `flags = 0` (bypassing deflate compression because JPEG/WebP bytes are pre-compressed).
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    maybe_pkt = slot.take_next() => {
                        let Some(pkt) = maybe_pkt else { break };
                        let encoded = pkt.encode();
                        if write_raw_frame(&mut uni_send, &encoded).await.is_err() {
                            break;
                        }
                    }
                }
            }
            let _ = uni_send.finish();
            slot.close();
            (unsubscribe)();
        });

        Ok(json!({
            "streamId": handle.stream_id,
            "tabId": handle.tab_id,
            "width": handle.width,
            "height": handle.height,
            "dpr": handle.dpr,
            "transport": "iroh_uni_raw_media_frame",
        }))
    }

    async fn maybe_auto_approve(
        &self,
        host: &str,
        cascade_id: &str,
        session_id: &str,
        pending: &PendingInteractionEntry,
    ) -> bool {
        let (policy, browser_session_auto_allow) = {
            let prefs = self.prefs.read().await;
            let entry = prefs.get(session_id);
            (
                entry.and_then(|p| p.permission.clone()),
                entry.is_some_and(|p| p.browser_session_auto_allow),
            )
        };
        let Some(policy) = policy else {
            return false;
        };
        let allow = should_auto_approve_with_options(
            &pending.approval,
            &policy,
            ApprovalDecisionOptions {
                browser_session_auto_allow,
            },
        );
        if !allow {
            return false;
        }
        let key = format!("{session_id}:{}", pending.request_id);
        {
            let mut seen = self.auto_approved_keys.lock().await;
            if !seen.insert(key) {
                return false;
            }
        }
        let resp = build_approval_response(&pending.approval, true, false);
        self.backend
            .respond_approval(host.to_owned(), cascade_id.to_owned(), resp)
            .await
            .is_ok()
    }

    async fn refresh_followed_session(&self, session_id: &str, host: &str, cascade_id: &str) {
        let (window, existing_from, start_gen, project_path, prev_cache, prev_first_seen) = {
            let follows = self.follows.lock().await;
            let Some(f) = follows.get(session_id) else {
                return;
            };
            (
                f.window,
                Some(f.from_index),
                f.window_generation,
                f.project_path.clone(),
                f.worker_cache.clone(),
                f.worker_first_seen_ms.clone(),
            )
        };
        let Ok(snapshot) = self
            .backend
            .fetch_trajectory(host.to_owned(), cascade_id.to_owned())
            .await
        else {
            return;
        };
        let eff_project = if project_path.is_empty() {
            snapshot.workspace_paths.first().cloned().unwrap_or_default()
        } else {
            project_path
        };
        let built = self
            .build_session_update(
                host,
                session_id,
                &eff_project,
                &snapshot,
                window,
                existing_from,
                &prev_cache,
                &prev_first_seen,
            )
            .await;

        if let Some(ref p) = built.pending
            && self.maybe_auto_approve(host, cascade_id, session_id, p).await
        {
            return;
        }

        let real_sid = encode_session_id(host, cascade_id);
        let raw_kind = classify_summary_status(&snapshot.status);
        let next_live = built
            .update
            .get("live")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        match raw_kind {
            SummaryStatusKind::Canceled => {
                self.emit_activity(SessionActivityEvent::Canceled {
                    real_session_id: real_sid,
                });
            }
            SummaryStatusKind::Error | SummaryStatusKind::NeedsInput => {}
            _ if next_live && built.pending.is_none() => {
                self.emit_activity(SessionActivityEvent::ObservedRunning {
                    real_session_id: real_sid,
                });
            }
            _ => {}
        }

        let (outbound, state_changed) = {
            let mut follows = self.follows.lock().await;
            let Some(f) = follows.get_mut(session_id) else {
                return;
            };
            // If `handle_earlier` mutated the visible window while this refresh was in flight,
            // drop this stale batch so we never shrink `count` or clobber `from_index`.
            if f.window_generation != start_gen {
                return;
            }
            let prev_live = f
                .last_sent_update
                .as_ref()
                .and_then(|u| u.get("live"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let prev_pending_id = f.pending.as_ref().map(|p| p.request_id.clone());
            let next_pending_id = built.pending.as_ref().map(|p| p.request_id.clone());
            let state_changed = prev_live != next_live || prev_pending_id != next_pending_id;

            f.all_items = built.all_items;
            f.from_index = built.from_index;
            f.pending = built.pending;
            f.active_diffs = built.active_diffs;
            f.worker_cache = built.worker_cache;
            f.worker_first_seen_ms = built.worker_first_seen_ms;
            if !eff_project.is_empty() {
                f.project_path = eff_project;
            }
            let outbound = if f.last_sent_update.as_ref() == Some(&built.update) {
                None
            } else {
                // Compute incremental tail update compatible with BaoCode LinkSessionMirror
                let common_prefix = f
                    .last_visible_items
                    .iter()
                    .zip(built.visible_items.iter())
                    .take_while(|(a, b)| a == b)
                    .count();
                let mut wire_update = built.update.clone();
                if common_prefix > 0 && common_prefix <= f.last_visible_items.len() {
                    wire_update["start"] = json!(common_prefix);
                    wire_update["items"] = json!(&built.visible_items[common_prefix..]);
                }
                f.last_visible_items = built.visible_items;
                f.last_sent_update = Some(built.update);
                Some(wire_update)
            };
            (outbound, state_changed)
        };
        if let Some(update) = outbound {
            self.peer.emit("session", Some(update));
        }
        if state_changed {
            self.emit_state_now().await;
        }
    }

    fn spawn_follow_loop(
        bridge: Arc<Self>,
        session_id: String,
        host: String,
        cascade_id: String,
        mut cancel_rx: tokio::sync::watch::Receiver<bool>,
    ) {
        tokio::spawn(async move {
            loop {
                let fast = {
                    let now = now_epoch_ms();
                    let follows = bridge.follows.lock().await;
                    follows.get(&session_id).is_some_and(|f| {
                        f.force_fast_until_ms > now
                            || f.last_sent_update
                                .as_ref()
                                .and_then(|u| u.get("live"))
                                .and_then(Value::as_bool)
                                .unwrap_or(false)
                    })
                };
                let delay = if fast {
                    FOLLOW_POLL_ACTIVE_MS
                } else {
                    FOLLOW_POLL_IDLE_MS
                };
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(delay)) => {
                        if *cancel_rx.borrow() {
                            break;
                        }
                        bridge.refresh_followed_session(&session_id, &host, &cascade_id).await;
                    }
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// Codecs: Antigravity steps / approvals / quota -> BaoCode Link v2 JSON
// ---------------------------------------------------------------------------

fn is_live_status(status: &str) -> bool {
    let lower = status.to_ascii_lowercase();
    lower.contains("running") || lower.contains("waiting") || lower.contains("pending")
}

pub fn map_summary_status(status: &str) -> &'static str {
    let lower = status.to_ascii_lowercase();
    if lower.contains("waiting") {
        "needsInput"
    } else if lower.contains("running")
        || lower.contains("active")
        || lower.contains("streaming")
        || lower.contains("background")
    {
        "running"
    } else {
        "idle"
    }
}

fn parse_duration_seconds(val: Option<&Value>) -> Option<u64> {
    match val? {
        Value::Number(n) => n.as_u64().or_else(|| n.as_f64().map(|f| f.round().max(0.0) as u64)),
        Value::String(s) => {
            let trimmed = s.trim();
            if let Some(secs) = trimmed.strip_suffix('s') {
                secs.parse::<f64>().ok().map(|f| f.round().max(0.0) as u64)
            } else {
                trimmed.parse::<u64>().ok()
            }
        }
        Value::Object(obj) => obj
            .get("seconds")
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))),
        _ => None,
    }
}

fn has_explicit_tz(raw: &str) -> bool {
    let s = raw.trim();
    if s.len() < 19 || !s.is_ascii() {
        return false;
    }
    let mut rest = &s[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_end = after_dot
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(after_dot.len());
        rest = &after_dot[frac_end..];
    }
    !rest.is_empty()
}

fn host_local_utc_offset_secs() -> i64 {
    static OFFSET: OnceLock<i64> = OnceLock::new();
    *OFFSET.get_or_init(|| {
        rusqlite::Connection::open_in_memory()
            .ok()
            .and_then(|conn| {
                conn.query_row(
                    "SELECT CAST(strftime('%s', datetime('now', 'localtime')) AS INTEGER) - CAST(strftime('%s', 'now') AS INTEGER)",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .ok()
            })
            .filter(|off| off.abs() <= 15 * 3_600)
            .unwrap_or(0)
    })
}

fn parse_timestamp_ms(raw: &str) -> Option<u64> {
    parse_timestamp_ms_with_naive_offset(raw, 0)
}

fn parse_timestamp_ms_with_naive_offset(raw: &str, naive_offset_secs: i64) -> Option<u64> {
    if let Ok(n) = raw.trim().parse::<u64>() {
        return Some(if n < 10_000_000_000 { n * 1000 } else { n });
    }
    let base_secs = chat::parse_iso8601_to_unix_secs(raw)?;
    let adjusted = if has_explicit_tz(raw) {
        base_secs
    } else {
        base_secs - naive_offset_secs
    };
    Some(adjusted.max(0) as u64 * 1000)
}

/// Estimates the timezone offset (local - UTC, in seconds) for timezone-less `board.jsonl`
/// timestamps by pairing atomic `brief` posts with LS UTC `createdTime` on the same workers,
/// falling back to the host's local UTC offset when no paired samples exist.
fn estimate_board_tz_offset_secs(
    members: &[crate::swarm::MobileSwarmMember],
    messages: &[crate::swarm::MobileSwarmMessage],
) -> i64 {
    let mut worker_utc_by_lower: HashMap<String, i64> = HashMap::new();
    for m in members {
        if m.is_coordinator {
            continue;
        }
        if let Some(raw) = m.started_at.as_deref()
            && has_explicit_tz(raw)
            && let Some(secs) = chat::parse_iso8601_to_unix_secs(raw)
        {
            worker_utc_by_lower.insert(m.name.to_ascii_lowercase(), secs);
        }
    }
    let mut samples: Vec<i64> = Vec::new();
    for msg in messages {
        if !msg.is_brief {
            continue;
        }
        let Some(raw) = msg.time.as_deref() else {
            continue;
        };
        if has_explicit_tz(raw) {
            continue;
        }
        let Some(naive_secs) = chat::parse_iso8601_to_unix_secs(raw) else {
            continue;
        };
        for target in &msg.mentions {
            let Some(&worker_utc) = worker_utc_by_lower.get(&target.to_ascii_lowercase()) else {
                continue;
            };
            let diff = naive_secs - worker_utc;
            let snapped = ((diff as f64 / 1800.0).round() as i64) * 1800;
            if (diff - snapped).abs() <= 120 && snapped.abs() <= 15 * 3_600 {
                samples.push(snapped);
            }
        }
    }
    if !samples.is_empty() {
        samples.sort();
        return samples[samples.len() / 2];
    }
    host_local_utc_offset_secs()
}

fn path_basename(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_owned()
}

pub fn normalize_rel_path(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_owned()
}

pub fn relative_to_project(project_path: &str, raw_path: &str) -> String {
    let clean = raw_path
        .trim()
        .trim_start_matches("file://")
        .replace('\\', "/");
    let proj = project_path
        .trim()
        .trim_end_matches(['/', '\\'])
        .replace('\\', "/");
    if proj.is_empty() {
        return normalize_rel_path(&clean);
    }
    let prefix = format!("{proj}/");
    if let Some(rest) = clean.strip_prefix(&prefix) {
        return normalize_rel_path(rest);
    }
    if clean.len() > prefix.len()
        && clean.is_char_boundary(prefix.len())
        && clean[..prefix.len()].eq_ignore_ascii_case(&prefix)
    {
        return normalize_rel_path(&clean[prefix.len()..]);
    }
    normalize_rel_path(&clean)
}

fn same_project_path(a: &str, b: &str) -> bool {
    let na = a.trim().trim_end_matches(['/', '\\']).replace('\\', "/");
    let nb = b.trim().trim_end_matches(['/', '\\']).replace('\\', "/");
    na == nb || na.eq_ignore_ascii_case(&nb)
}

pub fn image_mime_for_path(path: &str) -> Option<&'static str> {
    let lower = path.trim().to_ascii_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else {
        None
    }
}

fn to_baocode_permission(raw: &str) -> &'static str {
    match raw.trim() {
        "acceptEdits" | "auto_safe" => "acceptEdits",
        "bypassPermissions" | "auto_all" => "bypassPermissions",
        _ => "default",
    }
}

fn encode_mobile_extensions(records: &[MobileExtensionRecord]) -> Value {
    let items: Vec<Value> = records
        .iter()
        .filter(|r| !r.name.trim().is_empty())
        .map(|r| {
            let mut obj = json!({
                "kind": r.kind,
                "scope": r.scope,
                "name": r.name.trim(),
                "description": r.description.trim(),
            });
            if let Some(ref project) = r.project
                && !project.trim().is_empty()
            {
                obj["project"] = json!(project.trim());
            }
            if let Some(enabled) = r.enabled {
                obj["enabled"] = json!(enabled);
            }
            obj
        })
        .collect();
    json!({ "items": items })
}

const EFFORT_ORDER: [&str; 4] = ["low", "medium", "high", "xhigh"];

fn normalize_effort_token(raw: &str) -> Option<&'static str> {
    let compact: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '_')
        .collect();
    match compact.as_str() {
        "low" | "minimal" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" | "extrahigh" | "max" => Some("xhigh"),
        _ => None,
    }
}

fn parse_model_effort_suffix(label: &str) -> (String, Option<&'static str>) {
    let trimmed = label.trim();
    if let Some(without_close) = trimmed.strip_suffix(')')
        && let Some(open_idx) = without_close.rfind('(')
    {
        let inner = &without_close[open_idx + 1..];
        if let Some(effort) = normalize_effort_token(inner) {
            let base = trimmed[..open_idx].trim();
            if !base.is_empty() {
                return (base.to_owned(), Some(effort));
            }
        }
    }
    (trimmed.to_owned(), None)
}

#[derive(Debug, Clone)]
struct MobileModelFamily {
    canonical_id: String,
    base_label: String,
    variants: HashMap<&'static str, Model>,
    supported_efforts: Vec<&'static str>,
    default_model: Model,
}

#[derive(Debug, Clone)]
struct ResolvedMobileModel {
    family_id: String,
    actual_model_id: String,
    selected_effort: String,
    supported_efforts: Vec<&'static str>,
}

fn group_mobile_model_families(models: &[Model]) -> Vec<MobileModelFamily> {
    let mut families: Vec<MobileModelFamily> = Vec::new();
    let mut key_to_idx: HashMap<String, usize> = HashMap::new();

    for model in models {
        let raw_label = if model.label.trim().is_empty() {
            model.id.trim()
        } else {
            model.label.trim()
        };
        let (base_label, effort) = parse_model_effort_suffix(raw_label);
        let normalized_base = base_label.to_ascii_lowercase();

        let mut key = normalized_base.clone();
        if let Some(&idx) = key_to_idx.get(&key) {
            let existing = &mut families[idx];
            if let Some(eff) = effort {
                existing.variants.entry(eff).or_insert_with(|| model.clone());
                continue;
            }
            if existing.variants.is_empty() && existing.default_model.id != model.id {
                key = format!("{normalized_base}::{}", model.id);
            } else {
                continue;
            }
        }

        let mut variants = HashMap::new();
        if let Some(eff) = effort {
            variants.insert(eff, model.clone());
        }
        let idx = families.len();
        key_to_idx.insert(key, idx);
        families.push(MobileModelFamily {
            canonical_id: model.id.clone(),
            base_label,
            variants,
            supported_efforts: Vec::new(),
            default_model: model.clone(),
        });
    }

    for fam in &mut families {
        fam.supported_efforts = EFFORT_ORDER
            .iter()
            .copied()
            .filter(|eff| fam.variants.contains_key(eff))
            .collect();
        if !fam.supported_efforts.is_empty() {
            let chosen = fam
                .variants
                .get("high")
                .or_else(|| fam.variants.get("medium"))
                .or_else(|| fam.variants.get(fam.supported_efforts[0]))
                .cloned()
                .unwrap_or_else(|| fam.default_model.clone());
            fam.canonical_id = chosen.id.clone();
            fam.default_model = chosen;
        }
    }

    families
}

fn find_family_match(
    families: &[MobileModelFamily],
    raw: &str,
) -> Option<(usize, Option<&'static str>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    for (idx, fam) in families.iter().enumerate() {
        for (&eff, variant) in &fam.variants {
            if variant.id == trimmed {
                return Some((idx, Some(eff)));
            }
        }
        if fam.canonical_id == trimmed || fam.default_model.id == trimmed {
            return Some((idx, None));
        }
    }
    let lower = trimmed.to_ascii_lowercase();
    for (idx, fam) in families.iter().enumerate() {
        if fam.base_label.to_ascii_lowercase() == lower {
            return Some((idx, None));
        }
        for (&eff, variant) in &fam.variants {
            if variant.label.to_ascii_lowercase() == lower {
                return Some((idx, Some(eff)));
            }
        }
        if fam.default_model.label.to_ascii_lowercase() == lower {
            return Some((idx, None));
        }
    }
    None
}

fn resolve_mobile_model_and_effort(
    models: &[Model],
    preferred_model: Option<&str>,
    preferred_effort: Option<&str>,
    default_model: Option<&str>,
    default_effort: Option<&str>,
) -> Option<ResolvedMobileModel> {
    let families = group_mobile_model_families(models);
    if families.is_empty() {
        return None;
    }

    let pref_match = preferred_model.and_then(|raw| find_family_match(&families, raw));
    let def_match = default_model.and_then(|raw| find_family_match(&families, raw));

    let (fam_idx, implied_effort) = pref_match
        .or(def_match)
        .unwrap_or((0, None));
    let fam = &families[fam_idx];

    let candidate_effort = preferred_effort
        .and_then(normalize_effort_token)
        .or(implied_effort)
        .or_else(|| default_effort.and_then(normalize_effort_token))
        .unwrap_or("medium");

    let (selected_effort, actual_model_id) = if fam.supported_efforts.is_empty() {
        (candidate_effort.to_owned(), fam.default_model.id.clone())
    } else if let Some(variant) = fam.variants.get(candidate_effort) {
        (candidate_effort.to_owned(), variant.id.clone())
    } else {
        let fallback_eff = ["high", "medium", "low", "xhigh"]
            .into_iter()
            .find(|e| fam.variants.contains_key(e))
            .unwrap_or(fam.supported_efforts[0]);
        let variant_id = fam
            .variants
            .get(fallback_eff)
            .map(|m| m.id.clone())
            .unwrap_or_else(|| fam.default_model.id.clone());
        (fallback_eff.to_owned(), variant_id)
    };

    Some(ResolvedMobileModel {
        family_id: fam.canonical_id.clone(),
        actual_model_id,
        selected_effort,
        supported_efforts: fam.supported_efforts.clone(),
    })
}

fn effort_option_json(id: &str) -> Value {
    match id {
        "low" => json!({ "id": "low", "label": "低", "description": "快速响应，轻度思考" }),
        "medium" => json!({ "id": "medium", "label": "中", "description": "均衡速度与推理深度" }),
        "high" => json!({ "id": "high", "label": "高", "description": "深入思考，适合复杂问题" }),
        _ => json!({ "id": "xhigh", "label": "极高", "description": "最大推理预算" }),
    }
}

fn build_mobile_choices_from_catalog(
    models: &[Model],
    pref: Option<&SessionPreferences>,
    defaults: Option<&HostDefaults>,
) -> (Vec<Value>, Option<String>) {
    let families = group_mobile_model_families(models);
    let resolved = resolve_mobile_model_and_effort(
        models,
        pref.and_then(|p| p.model.as_deref()),
        pref.and_then(|p| p.effort.as_deref()),
        defaults.map(|d| d.default_model.as_str()),
        defaults.map(|d| d.default_effort.as_str()),
    );

    let mut choices = Vec::new();
    if !families.is_empty() {
        let options: Vec<Value> = families
            .iter()
            .map(|fam| {
                json!({
                    "id": fam.canonical_id,
                    "label": fam.base_label,
                    "group": model_group_key(&fam.base_label),
                    "groupLabel": model_group_label(&fam.base_label),
                })
            })
            .collect();
        let mut c = json!({
            "kind": "model",
            "options": options,
        });
        if let Some(ref r) = resolved {
            c["selected"] = json!(r.family_id);
        }
        choices.push(c);
    }

    let effort_ids: Vec<&str> = match resolved.as_ref() {
        Some(r) if !r.supported_efforts.is_empty() => r.supported_efforts.clone(),
        _ => EFFORT_ORDER.to_vec(),
    };
    let selected_effort = resolved
        .as_ref()
        .map(|r| r.selected_effort.clone())
        .or_else(|| {
            pref.and_then(|p| p.effort.as_deref())
                .and_then(normalize_effort_token)
                .map(str::to_owned)
        })
        .or_else(|| {
            defaults
                .and_then(|d| normalize_effort_token(&d.default_effort))
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "medium".to_owned());

    choices.push(json!({
        "kind": "effort",
        "selected": selected_effort,
        "options": effort_ids.into_iter().map(effort_option_json).collect::<Vec<_>>(),
    }));

    let selected_perm = pref
        .and_then(|p| p.permission.as_deref())
        .or_else(|| defaults.map(|d| d.approval_policy.as_str()))
        .map(to_baocode_permission)
        .unwrap_or("default");
    choices.push(json!({
        "kind": "permission",
        "selected": selected_perm,
        "options": [
            { "id": "default", "label": "逐项批准", "description": "写文件与执行命令前弹窗审批" },
            { "id": "acceptEdits", "label": "仅高危询问", "description": "常规文件操作自动通过，命令执行仍确认" },
            { "id": "bypassPermissions", "label": "全自动放行", "description": "所有审批自动通过（谨慎）", "caution": true },
        ],
    }));
    choices.push(json!({
        "kind": "mode",
        "selected": "agent",
        "options": [
            { "id": "agent", "label": "Agent", "description": "直接执行并实时交互" },
        ],
    }));

    let actual_model = resolved.map(|r| r.actual_model_id);
    (choices, actual_model)
}

fn model_slug_tokens(raw: &str) -> Vec<String> {
    raw.to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn friendly_model_display_name(raw: &str, catalog: &[Model]) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(m) = catalog
        .iter()
        .find(|m| m.id == trimmed || m.id.eq_ignore_ascii_case(trimmed))
    {
        return m.label.clone();
    }
    if let Some(m) = catalog
        .iter()
        .find(|m| m.label.eq_ignore_ascii_case(trimmed))
    {
        return m.label.clone();
    }

    // Fuzzy token matching against catalog (e.g. `gemini-4-neon-xhigh` -> `Gemini Neon (XHigh)`)
    let raw_tokens = model_slug_tokens(trimmed);
    if !raw_tokens.is_empty() && !catalog.is_empty() {
        let raw_non_num: Vec<&str> = raw_tokens
            .iter()
            .map(String::as_str)
            .filter(|t| !t.chars().all(|c| c.is_ascii_digit()))
            .collect();
        for m in catalog {
            let cat_tokens = model_slug_tokens(&m.label);
            if cat_tokens == raw_tokens {
                return m.label.clone();
            }
            let cat_non_num: Vec<&str> = cat_tokens
                .iter()
                .map(String::as_str)
                .filter(|t| !t.chars().all(|c| c.is_ascii_digit()))
                .collect();
            if !raw_non_num.is_empty() && cat_non_num == raw_non_num {
                return m.label.clone();
            }
        }
    }

    // If already human-formatted (contains spaces and uppercase), preserve it
    if trimmed.contains(' ') && trimmed.chars().any(|c| c.is_ascii_uppercase()) {
        return trimmed.to_owned();
    }

    // Fallback slug humanizer (e.g. `gemini-4-neon-xhigh` -> `Gemini 4 Neon (XHigh)`)
    let parts: Vec<&str> = trimmed
        .split(['-', '_'])
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return trimmed.to_owned();
    }

    let mut body = parts;
    let suffix_label = body.last().and_then(|last| match last.to_ascii_lowercase().as_str() {
        "xhigh" => Some("XHigh"),
        "high" => Some("High"),
        "medium" => Some("Medium"),
        "low" => Some("Low"),
        _ => None,
    });
    if suffix_label.is_some() && body.len() > 1 {
        body.pop();
    }

    let mut formatted: Vec<String> = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < body.len() {
        let part = body[i];
        let lower = part.to_ascii_lowercase();
        if part.chars().all(|c| c.is_ascii_digit())
            && i + 1 < body.len()
            && body[i + 1].chars().all(|c| c.is_ascii_digit())
            && body[i + 1].len() == 1
        {
            formatted.push(format!("{part}.{}", body[i + 1]));
            i += 2;
            continue;
        }
        let nice = match lower.as_str() {
            "gpt" => "GPT".to_owned(),
            "o1" | "o3" | "o4" => lower,
            "ai" => "AI".to_owned(),
            "pro" => "Pro".to_owned(),
            "flash" => "Flash".to_owned(),
            "lite" => "Lite".to_owned(),
            "mini" => "Mini".to_owned(),
            _ => {
                let mut chars = lower.chars();
                match chars.next() {
                    Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                    None => String::new(),
                }
            }
        };
        if !nice.is_empty() {
            formatted.push(nice);
        }
        i += 1;
    }

    let base = formatted.join(" ");
    match suffix_label {
        Some(eff) if !base.is_empty() => format!("{base} ({eff})"),
        _ if !base.is_empty() => base,
        _ => trimmed.to_owned(),
    }
}

fn pick_catalog_model(
    models: &[Model],
    preferred: Option<&str>,
    default_model: Option<&str>,
) -> Option<String> {
    let find_in_catalog = |raw: &str| -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(m) = models.iter().find(|m| m.id == trimmed) {
            return Some(m.id.clone());
        }
        let lower = trimmed.to_ascii_lowercase();
        if let Some(m) = models
            .iter()
            .find(|m| m.label.to_ascii_lowercase() == lower)
        {
            return Some(m.id.clone());
        }
        None
    };

    if let Some(p) = preferred.and_then(find_in_catalog) {
        return Some(p);
    }
    if let Some(d) = default_model.and_then(find_in_catalog) {
        return Some(d);
    }
    if let Some(first) = models.first() {
        return Some(first.id.clone());
    }
    // Only fall back to raw ID if catalog wasn't loaded and it's a valid MODEL_ id
    preferred
        .or(default_model)
        .map(str::trim)
        .filter(|m| m.starts_with("MODEL_"))
        .map(str::to_owned)
}

fn parse_optional_paths(val: Option<&Value>) -> Option<Vec<String>> {
    let arr = val?.as_array()?;
    let list: Vec<String> = arr
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    (!list.is_empty()).then_some(list)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push('…');
    out
}

fn model_group_key(label: &str) -> &'static str {
    let lower = label.to_ascii_lowercase();
    if lower.contains("claude") {
        "anthropic"
    } else if lower.contains("gemini") || lower.contains("helium") {
        "google"
    } else if lower.contains("gpt") || lower.contains("o3") || lower.contains("o4") {
        "openai"
    } else {
        "other"
    }
}

fn model_group_label(label: &str) -> &'static str {
    match model_group_key(label) {
        "anthropic" => "Claude",
        "google" => "Gemini",
        "openai" => "OpenAI",
        _ => "其他模型",
    }
}

fn parse_mobile_images(val: Option<&Value>) -> Vec<ImageAttachment> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .enumerate()
        .filter_map(|(i, img)| {
            let data = img.get("data").and_then(Value::as_str)?.trim();
            if data.is_empty() {
                return None;
            }
            let mime = img
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("image/png")
                .to_owned();
            let name = img
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("mobile-image-{}.png", i + 1));
            Some(ImageAttachment {
                name,
                mime_type: mime,
                base64: data.to_owned(),
            })
        })
        .collect()
}

/// Converts raw Antigravity trajectory steps into BaoCode `ChatCodec` JSON items.
pub fn steps_to_mobile_items(steps: &[Value]) -> Vec<Value> {
    steps_to_mobile_items_with_live(steps, "", false)
}

pub fn steps_to_mobile_items_in_project(steps: &[Value], project_path: &str) -> Vec<Value> {
    steps_to_mobile_items_with_live(steps, project_path, false)
}

pub fn steps_to_mobile_items_with_live(
    steps: &[Value],
    project_path: &str,
    live: bool,
) -> Vec<Value> {
    steps_to_mobile_items_with_swarm(steps, project_path, live, None)
}

pub fn steps_to_mobile_items_with_swarm(
    steps: &[Value],
    project_path: &str,
    live: bool,
    swarm: Option<&SwarmProjection>,
) -> Vec<Value> {
    steps_to_mobile_items_inner(steps, project_path, live, swarm, false, None)
}

fn worker_cache_key(member: &crate::swarm::MobileSwarmMember) -> String {
    if !member.id.is_empty() {
        member.id.clone()
    } else {
        format!("name:{}", member.name)
    }
}

fn worker_related_board_sig(
    messages: &[crate::swarm::MobileSwarmMessage],
    worker_name: &str,
) -> (usize, u64) {
    let mut count = 0usize;
    let mut max_seq = 0u64;
    for msg in messages {
        if msg.is_brief || msg.text.trim().is_empty() {
            continue;
        }
        let related = msg.agent.eq_ignore_ascii_case(worker_name)
            || msg.is_all
            || msg
                .mentions
                .iter()
                .any(|m| m.eq_ignore_ascii_case(worker_name));
        if related {
            count += 1;
            if msg.seq > max_seq {
                max_seq = msg.seq;
            }
        }
    }
    (count, max_seq)
}

fn first_non_empty_line(text: &str, max_chars: usize) -> Option<String> {
    for raw in text.lines() {
        let cleaned = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        if !cleaned.is_empty() {
            return Some(truncate_chars(&cleaned, max_chars));
        }
    }
    None
}

fn session_has_swarm_hint(steps: &[Value], known_from_summary: bool) -> bool {
    if known_from_summary {
        return true;
    }
    for step in steps {
        if let Some(text) = crate::chat::user_input_text(step) {
            let trimmed = text.trim();
            if trimmed == "/swarm"
                || trimmed.starts_with("/swarm ")
                || trimmed.starts_with("/swarm\n")
            {
                return true;
            }
        }
        for ptr in [
            "/metadata/toolCall/name",
            "/mcpToolCall/toolName",
            "/generic/toolCall/name",
            "/generic/toolName",
            "/generic/name",
        ] {
            if let Some(name) = step.pointer(ptr).and_then(Value::as_str) {
                let clean = clean_tool_name(name);
                if matches!(clean, "swarm" | "read_board" | "post_message" | "swarm_wait") {
                    return true;
                }
            }
        }
        if let Some(calls) = step
            .pointer("/plannerResponse/toolCalls")
            .and_then(Value::as_array)
        {
            for call in calls {
                if let Some(name) = call.get("name").and_then(Value::as_str) {
                    let clean = clean_tool_name(name);
                    if matches!(clean, "swarm" | "read_board" | "post_message" | "swarm_wait") {
                        return true;
                    }
                }
            }
        }
        if let Some(raw) = extract_generic_result_str(step)
            && raw.contains("sidecar://swarm/swarm_board/")
        {
            return true;
        }
    }
    false
}

fn merge_coordinator_fallback_into_snapshot(
    primary: &mut crate::swarm::MobileSwarmSnapshot,
    fallback: crate::swarm::MobileSwarmSnapshot,
) {
    if primary.title.is_none() {
        primary.title = fallback.title;
    }
    for fb in fallback.members {
        if fb.is_coordinator {
            if let Some(coord) = primary.members.iter_mut().find(|m| m.is_coordinator)
                && coord.model.is_none()
            {
                coord.model = fb.model;
            }
            continue;
        }
        if let Some(existing) = primary.members.iter_mut().find(|m| {
            !m.is_coordinator
                && ((!fb.id.is_empty() && m.id == fb.id) || m.name.eq_ignore_ascii_case(&fb.name))
        }) {
            if existing.brief.is_none() {
                existing.brief = fb.brief;
            }
            if existing.model.is_none() {
                existing.model = fb.model;
            }
            if existing.id.is_empty() {
                existing.id = fb.id;
            }
        } else {
            primary.members.push(fb);
        }
    }

    let existing_seqs: HashSet<u64> = primary.messages.iter().map(|m| m.seq).collect();
    let mut added_msg = false;
    for msg in fallback.messages {
        if !existing_seqs.contains(&msg.seq) {
            primary.messages.push(msg);
            added_msg = true;
        }
    }
    if added_msg {
        primary.messages.sort_by_key(|m| m.seq);
    }
}

fn strip_leading_worker_mention<'a>(text: &'a str, worker_name: &str) -> Option<&'a str> {
    let trimmed = text.trim_start();
    let rest = trimmed.strip_prefix('@')?;
    if rest.len() < worker_name.len()
        || !rest.is_char_boundary(worker_name.len())
        || !rest[..worker_name.len()].eq_ignore_ascii_case(worker_name)
    {
        return None;
    }
    let after = &rest[worker_name.len()..];
    match after.chars().next() {
        None => Some(""),
        Some(ch) if ch.is_whitespace() || matches!(ch, ':' | '：' | ',' | '，' | '-') => {
            Some(after.trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '：' | ',' | '，' | '-')
            }))
        }
        _ => None,
    }
}

fn encode_board_message_card(
    msg: &crate::swarm::MobileSwarmMessage,
    board_tz_offset_secs: i64,
    canonical_by_lower: &HashMap<String, String>,
) -> Value {
    let sender = canonical_by_lower
        .get(&msg.agent.to_ascii_lowercase())
        .map(String::as_str)
        .unwrap_or(msg.agent.as_str());
    let mut item = json!({
        "t": "user",
        "text": msg.text.trim(),
        "agent": format!("@{sender}"),
    });
    if let Some(ms) = msg
        .time
        .as_deref()
        .and_then(|raw| parse_timestamp_ms_with_naive_offset(raw, board_tz_offset_secs))
    {
        item["at"] = json!(ms);
    }
    item
}

#[allow(clippy::too_many_arguments)]
fn build_worker_children_and_stats(
    member: &crate::swarm::MobileSwarmMember,
    raw_steps: &[Value],
    all_messages: &[crate::swarm::MobileSwarmMessage],
    own_posts: &[&crate::swarm::MobileSwarmMessage],
    project_path: &str,
    board_tz_offset_secs: i64,
    canonical_by_lower: &HashMap<String, String>,
) -> (Vec<Value>, usize, Option<String>, Option<String>) {
    let is_running = member.status.is_active();
    // Recursive step encoding with swarm=None and is_worker_child=true prevents infinite recursion.
    let step_items =
        steps_to_mobile_items_inner(raw_steps, project_path, is_running, None, true, None);
    let tool_uses = step_items
        .iter()
        .filter(|it| it.get("t").and_then(Value::as_str) == Some("tool"))
        .count();

    let activity = if is_running {
        derive_worker_activity(&step_items)
    } else {
        None
    };

    // Detect terminal failure on the worker's last meaningful step
    let failure = extract_worker_terminal_failure(raw_steps);

    let mut children = Vec::new();

    // 1. Incoming board messages mentioning this worker or @all
    for msg in all_messages {
        if msg.is_brief
            || msg.agent.eq_ignore_ascii_case(&member.name)
            || msg.text.trim().is_empty()
        {
            continue;
        }
        let mentions_me = msg.is_all
            || msg
                .mentions
                .iter()
                .any(|m| m.eq_ignore_ascii_case(&member.name));
        if !mentions_me {
            continue;
        }
        // Avoid duplicating the worker's own initial brief when falling back without `kind:"brief"`
        if let Some(ref brief) = member.brief
            && let Some(stripped) = strip_leading_worker_mention(&msg.text, &member.name)
            && stripped.trim() == brief.trim()
        {
            continue;
        }
        children.push(encode_board_message_card(
            msg,
            board_tz_offset_secs,
            canonical_by_lower,
        ));
    }

    // 2. Worker's own steps (thinking / tool / text / notice) with earlier board posts interleaved
    //    in-place right after their matching SendMessage tool call so multi-round reports stay in
    //    true chronological order with all intervening tool steps visible.
    let earlier_posts_slice: &[&crate::swarm::MobileSwarmMessage] = if is_running
        || (failure.is_some() && member.status != crate::swarm::MobileSwarmStatus::Killed)
    {
        own_posts
    } else if own_posts.len() > 1 {
        &own_posts[..own_posts.len() - 1]
    } else {
        &[]
    };

    let encode_post_text = |post: &crate::swarm::MobileSwarmMessage| -> Value {
        let mut obj = json!({
            "t": "text",
            "text": truncate_chars(post.text.trim(), MAX_TOOL_OUTPUT_CHARS),
        });
        if let Some(ms) = post
            .time
            .as_deref()
            .and_then(|raw| parse_timestamp_ms_with_naive_offset(raw, board_tz_offset_secs))
        {
            obj["at"] = json!(ms);
        }
        obj
    };

    if step_items.is_empty() {
        // Fallback when raw worker steps are unavailable: show earlier board posts directly
        for post in earlier_posts_slice {
            children.push(encode_post_text(post));
        }
    } else {
        let mut matched_posts: Vec<bool> = vec![false; earlier_posts_slice.len()];
        for item in step_items {
            let mut matched_idx: Option<usize> = None;
            if item.get("t").and_then(Value::as_str) == Some("tool")
                && item.get("tool").and_then(Value::as_str) == Some("SendMessage")
                && let Some(out) = item.get("output").and_then(Value::as_str).map(str::trim)
                && !out.is_empty()
            {
                let out_head: String = out.chars().take(80).collect();
                for (pi, post) in earlier_posts_slice.iter().enumerate() {
                    if matched_posts[pi] {
                        continue;
                    }
                    let post_trim = post.text.trim();
                    let post_head: String = post_trim.chars().take(80).collect();
                    if post_trim == out || (!out_head.is_empty() && post_head == out_head) {
                        matched_idx = Some(pi);
                        matched_posts[pi] = true;
                        break;
                    }
                }
            }
            children.push(item);
            if let Some(pi) = matched_idx {
                children.push(encode_post_text(earlier_posts_slice[pi]));
            }
        }
        // Only append unmatched earlier posts if none matched inside step_items (e.g. legacy steps without args)
        for (pi, post) in earlier_posts_slice.iter().enumerate() {
            if !matched_posts[pi] {
                children.push(encode_post_text(post));
            }
        }
    }

    let max_children = if member.status == crate::swarm::MobileSwarmStatus::Killed {
        MAX_KILLED_WORKER_CHILDREN
    } else {
        MAX_SWARM_WORKER_CHILDREN
    };
    if children.len() > max_children {
        let keep_tail = max_children.saturating_sub(1);
        let omitted = children.len() - keep_tail;
        let tail = children.split_off(omitted);
        let mut trimmed = Vec::with_capacity(keep_tail + 1);
        trimmed.push(json!({
            "t": "notice",
            "kind": "info",
            "text": format!("已省略更早的 {omitted} 条步骤"),
        }));
        trimmed.extend(tail);
        children = trimmed;
    }

    (children, tool_uses, activity, failure)
}

fn derive_worker_activity(step_items: &[Value]) -> Option<String> {
    for item in step_items.iter().rev() {
        match item.get("t").and_then(Value::as_str) {
            Some("tool") => {
                let label = item
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let target = item
                    .get("target")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let text = match (label, target) {
                    (Some(l), Some(t)) => format!("{l} {t}"),
                    (Some(l), None) => l.to_owned(),
                    (None, Some(t)) => t.to_owned(),
                    (None, None) => continue,
                };
                return Some(truncate_chars(&text, 96));
            }
            Some("thinking") => return Some("思考中…".to_owned()),
            Some("text") => {
                if let Some(t) = item.get("text").and_then(Value::as_str)
                    && let Some(line) = first_non_empty_line(t, 96)
                {
                    return Some(line);
                }
            }
            _ => {}
        }
    }
    None
}

fn extract_worker_terminal_failure(raw_steps: &[Value]) -> Option<String> {
    for step in raw_steps.iter().rev() {
        let step_type = step.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(
            step_type,
            "CORTEX_STEP_TYPE_CHECKPOINT"
                | "CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE"
                | "CORTEX_STEP_TYPE_CONVERSATION_HISTORY"
                | "CORTEX_STEP_TYPE_KNOWLEDGE_ARTIFACTS"
                | "CORTEX_STEP_TYPE_TASK_BOUNDARY"
                | "CORTEX_STEP_TYPE_SYSTEM_MESSAGE"
        ) {
            continue;
        }
        if let Some(err) = crate::chat::fatal_step_error(step) {
            return Some(err.to_owned());
        }
        if step_type == "CORTEX_STEP_TYPE_ERROR_MESSAGE" || step.get("errorMessage").is_some() {
            let err_text = step
                .pointer("/errorMessage/error/userErrorMessage")
                .or_else(|| step.pointer("/errorMessage/error/shortError"))
                .or_else(|| step.pointer("/errorMessage/error/message"))
                .or_else(|| step.pointer("/errorMessage/message"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(text) = err_text {
                return Some(text.to_owned());
            }
        }
        break;
    }
    None
}

fn encode_agent_item(worker: &ProjectedSwarmWorker) -> Value {
    let mut obj = json!({
        "t": "agent",
        "id": worker.id,
        "description": format!("@{}", worker.name),
        "agentType": "Swarm",
        "status": worker.status,
        "background": true,
    });
    if let Some(ref prompt) = worker.prompt {
        obj["prompt"] = json!(prompt);
    }
    if let Some(ref model) = worker.model {
        obj["model"] = json!(model);
    }
    if let Some(tool_uses) = worker.tool_uses {
        obj["toolUses"] = json!(tool_uses);
    }
    if let Some(ref activity) = worker.activity {
        obj["activity"] = json!(activity);
    }
    if let Some(started_at) = worker.started_at_ms {
        obj["startedAt"] = json!(started_at);
    }
    if let Some(duration) = worker.duration_ms {
        obj["duration"] = json!(duration);
    }
    if let Some(ref result) = worker.result {
        obj["result"] = json!(result);
    }
    if !worker.children.is_empty() {
        obj["children"] = json!(worker.children);
    }
    obj
}

fn encode_swarm_tasks(projection: &SwarmProjection) -> Vec<Value> {
    projection
        .workers
        .iter()
        .filter(|w| w.is_running)
        .map(|w| {
            let mut task = json!({
                "id": w.id,
                "kind": "agent",
                "description": format!("@{}", w.name),
                "status": "running",
                "startedAt": w.started_at_ms.unwrap_or(0),
                "toolUseId": w.id,
                "stoppable": true,
            });
            if let Some(ref summary) = w.summary {
                task["summary"] = json!(summary);
            }
            task
        })
        .collect()
}

#[derive(Debug, Clone)]
struct PlannerToolCallInfo {
    id: Option<String>,
    name: String,
    args: Option<Value>,
}

fn parse_json_value_arg(value: &Value) -> Option<Value> {
    if value.is_object() {
        Some(value.clone())
    } else {
        value
            .as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
    }
}

fn clean_tool_name(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed.strip_prefix("default_api:").unwrap_or(trimmed)
}

fn extract_generic_result_str(step: &Value) -> Option<&str> {
    let result = step.pointer("/generic/result")?;
    result
        .as_str()
        .or_else(|| result.get("result").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
}

fn extract_swarm_add_workers(args: Option<&Value>, result_json: Option<&Value>) -> Vec<(String, Option<String>, Option<String>)> {
    let mut out: Vec<(String, Option<String>, Option<String>)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let args_brief = args
        .and_then(|a| a.get("brief"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let args_model = args
        .and_then(|a| a.get("model"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    // 1. Prefer concrete worker list returned by tool result
    if let Some(res) = result_json
        && res.get("status").and_then(Value::as_str) == Some("added")
    {
        let res_model = res
            .get("model_display_name")
            .or_else(|| res.get("modelDisplayName"))
            .or_else(|| res.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let has_batch_list = ["workers", "members"].iter().any(|key| {
            res.get(*key)
                .and_then(Value::as_array)
                .is_some_and(|arr| !arr.is_empty())
        });
        let has_top_conv_id = res
            .get("conversation_id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        // Only emit top-level `name` when not a batch response, or when top-level itself has a conversation_id
        if (!has_batch_list || has_top_conv_id)
            && let Some(name) = res
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            let prompt = res
                .get("brief")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or(args_brief)
                .map(str::to_owned);
            if seen.insert(name.to_ascii_lowercase()) {
                out.push((
                    name.to_owned(),
                    prompt,
                    res_model.clone().or_else(|| args_model.clone()),
                ));
            }
        }
        for key in ["workers", "members"] {
            if let Some(arr) = res.get(key).and_then(Value::as_array) {
                for entry in arr {
                    if let Some(name) = entry
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let entry_model = entry
                            .get("model_display_name")
                            .or_else(|| entry.get("modelDisplayName"))
                            .or_else(|| entry.get("model"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .or_else(|| res_model.clone())
                            .or_else(|| args_model.clone());
                        let prompt = entry
                            .get("brief")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .or(args_brief)
                            .map(str::to_owned);
                        if seen.insert(name.to_ascii_lowercase()) {
                            out.push((name.to_owned(), prompt, entry_model));
                        }
                    }
                }
            }
        }
    }

    // 2. Fallback / supplement from call arguments (`name`, `tasks`, `n`)
    if out.is_empty()
        && let Some(a) = args
        && let Some(base_name) = a
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        if let Some(tasks) = a.get("tasks").and_then(Value::as_array)
            && !tasks.is_empty()
        {
            for (i, task) in tasks.iter().enumerate() {
                let shard = format!("{base_name}-{}", i + 1);
                let prompt = match (
                    task.as_str().map(str::trim).filter(|s| !s.is_empty()),
                    args_brief,
                ) {
                    (Some(t), Some(b)) => Some(format!("{t}\n\n{b}")),
                    (Some(t), None) => Some(t.to_owned()),
                    (None, Some(b)) => Some(b.to_owned()),
                    (None, None) => None,
                };
                if seen.insert(shard.to_ascii_lowercase()) {
                    out.push((shard, prompt, args_model.clone()));
                }
            }
        } else if let Some(n) = a.get("n").and_then(Value::as_u64)
            && n > 1
        {
            for i in 1..=n.min(32) {
                let shard = format!("{base_name}-{i}");
                if seen.insert(shard.to_ascii_lowercase()) {
                    out.push((shard, args_brief.map(str::to_owned), args_model.clone()));
                }
            }
        } else if seen.insert(base_name.to_ascii_lowercase()) {
            out.push((
                base_name.to_owned(),
                args_brief.map(str::to_owned),
                args_model,
            ));
        }
    }

    out
}

fn infer_swarm_board_anchor_seq(args: Option<&Value>, result_json: Option<&Value>) -> Option<u64> {
    let mut max_seq: Option<u64> = None;
    let mut bump = |val: u64| {
        max_seq = Some(max_seq.map_or(val, |prev| prev.max(val)));
    };
    if let Some(a) = args
        && let Some(since) = a
            .get("since")
            .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse().ok()))
    {
        bump(since);
    }
    if let Some(res) = result_json {
        if let Some(head) = res
            .get("head")
            .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse().ok()))
        {
            bump(head);
        }
        if let Some(msgs) = res.get("messages").and_then(Value::as_array) {
            for m in msgs {
                if let Some(seq) = m
                    .get("seq")
                    .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse().ok()))
                {
                    bump(seq);
                }
            }
        }
    }
    max_seq
}

fn format_board_time_hm(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let time_part = trimmed
        .split_once('T')
        .or_else(|| trimmed.split_once(' '))
        .map(|(_, t)| t)
        .unwrap_or(trimmed);
    let mut parts = time_part.split(':');
    let h = parts.next()?;
    let m = parts.next()?;
    if h.len() == 2 && m.len() == 2 && h.chars().all(|c| c.is_ascii_digit()) && m.chars().all(|c| c.is_ascii_digit()) {
        Some(format!("{h}:{m}"))
    } else {
        None
    }
}

fn swarm_state_zh(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "working" | "running" | "active" => "运行中",
        "waiting" | "idle" | "parked" => "等待中",
        "stopped" => "已暂停",
        "killed" | "done" | "finished" => "已结束",
        _ => "未知",
    }
}

fn format_swarm_roster_entries(entries: &[Value]) -> String {
    let mut lines = Vec::with_capacity(entries.len());
    for entry in entries {
        let name = entry
            .get("name")
            .or_else(|| entry.get("agent"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(name) = name else {
            continue;
        };
        let state = entry
            .get("state")
            .or_else(|| entry.get("phase"))
            .or_else(|| entry.get("status"))
            .and_then(Value::as_str)
            .map(swarm_state_zh);
        let model = entry
            .get("model_display_name")
            .or_else(|| entry.get("modelDisplayName"))
            .or_else(|| entry.get("model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|m| friendly_model_display_name(m, &[]));
        let mut parts = vec![format!("@{name}")];
        if let Some(st) = state {
            parts.push(st.to_owned());
        }
        if let Some(m) = model {
            parts.push(m);
        }
        lines.push(parts.join(" · "));
    }
    lines.join("\n")
}

fn format_swarm_board_output(raw: &str) -> String {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return truncate_chars(raw, MAX_TOOL_OUTPUT_CHARS);
    };
    if let Some(msgs) = val.get("messages").and_then(Value::as_array) {
        let head = val
            .get("head")
            .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse().ok()));
        if msgs.is_empty() {
            return match head {
                Some(h) => format!("暂无新消息（最新 #{h}）"),
                None => "暂无新消息".to_owned(),
            };
        }
        let mut blocks = Vec::with_capacity(msgs.len());
        for m in msgs {
            let seq = m
                .get("seq")
                .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse().ok()));
            let agent = m
                .get("agent")
                .or_else(|| m.get("sender"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("unknown");
            let time = m
                .get("time")
                .or_else(|| m.get("ts"))
                .or_else(|| m.get("created_at"))
                .and_then(Value::as_str)
                .and_then(format_board_time_hm);
            let text = m
                .get("text")
                .or_else(|| m.get("body"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let header = match (seq, time) {
                (Some(s), Some(t)) => format!("#{s} @{agent} ({t})"),
                (Some(s), None) => format!("#{s} @{agent}"),
                (None, Some(t)) => format!("@{agent} ({t})"),
                (None, None) => format!("@{agent}"),
            };
            if text.is_empty() {
                blocks.push(header);
            } else {
                blocks.push(format!("{header}\n{}", truncate_chars(text, 2400)));
            }
        }
        return truncate_chars(&blocks.join("\n\n"), MAX_TOOL_OUTPUT_CHARS);
    }
    if let Some(entries) = val
        .get("members")
        .or_else(|| val.get("roster"))
        .and_then(Value::as_array)
    {
        let formatted = format_swarm_roster_entries(entries);
        if !formatted.is_empty() {
            return truncate_chars(&formatted, MAX_TOOL_OUTPUT_CHARS);
        }
    }
    truncate_chars(raw, MAX_TOOL_OUTPUT_CHARS)
}

fn format_swarm_tool_output(action: &str, result_json: Option<&Value>, raw: &str) -> String {
    let Some(res) = result_json else {
        return truncate_chars(raw, MAX_TOOL_OUTPUT_CHARS);
    };
    if let Some(entries) = res
        .get("members")
        .or_else(|| res.get("roster"))
        .and_then(Value::as_array)
    {
        let formatted = format_swarm_roster_entries(entries);
        if !formatted.is_empty() {
            return truncate_chars(&formatted, MAX_TOOL_OUTPUT_CHARS);
        }
    }
    if let Some(models) = res.get("models").and_then(Value::as_array) {
        let lines: Vec<String> = models
            .iter()
            .filter_map(|m| {
                m.as_str()
                    .or_else(|| {
                        m.get("display_name")
                            .or_else(|| m.get("label"))
                            .or_else(|| m.get("name"))
                            .or_else(|| m.get("id"))
                            .and_then(Value::as_str)
                    })
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| format!("• {}", friendly_model_display_name(s, &[])))
            })
            .collect();
        if !lines.is_empty() {
            return truncate_chars(&lines.join("\n"), MAX_TOOL_OUTPUT_CHARS);
        }
    }
    let name = res
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title = res
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let model = res
        .get("model_display_name")
        .or_else(|| res.get("modelDisplayName"))
        .or_else(|| res.get("model"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|m| friendly_model_display_name(m, &[]));
    match action {
        "title" => {
            if let Some(t) = title {
                return format!("已将蜂群命名为：{t}");
            }
        }
        "kill" => {
            if let Some(n) = name {
                return format!("已移除蜂群成员 @{n}");
            }
        }
        "model" => match (name, model) {
            (Some(n), Some(m)) => return format!("已将 @{n} 的模型切换为 {m}"),
            (None, Some(m)) => return format!("已切换模型为 {m}"),
            _ => {}
        },
        _ => {}
    }
    if let Some(err) = res
        .get("error")
        .or_else(|| res.get("message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return truncate_chars(err, MAX_TOOL_OUTPUT_CHARS);
    }
    truncate_chars(raw, MAX_TOOL_OUTPUT_CHARS)
}

fn build_swarm_tool_item(
    args: Option<&Value>,
    result_json: Option<&Value>,
    result_str: Option<&str>,
    status: &str,
) -> Value {
    let running = status == "running";
    let inferred_action = result_json
        .and_then(|r| r.get("status").and_then(Value::as_str))
        .and_then(|st| match st {
            "added" => Some("add"),
            "killed" => Some("kill"),
            "titled" => Some("title"),
            "switched" | "model_switched" | "updated" => Some("model"),
            _ => None,
        })
        .or_else(|| {
            result_json.and_then(|r| {
                (r.get("members").is_some() || r.get("roster").is_some()).then_some("status")
            })
        });
    let action = args
        .and_then(|a| a.get("action").and_then(Value::as_str))
        .or(inferred_action)
        .unwrap_or("");
    let name = args
        .and_then(|a| a.get("name").and_then(Value::as_str))
        .or_else(|| result_json.and_then(|r| r.get("name").and_then(Value::as_str)))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title = args
        .and_then(|a| a.get("title").and_then(Value::as_str))
        .or_else(|| result_json.and_then(|r| r.get("title").and_then(Value::as_str)))
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let model = args
        .and_then(|a| a.get("model").and_then(Value::as_str))
        .or_else(|| {
            result_json.and_then(|r| {
                r.get("model_display_name")
                    .or_else(|| r.get("modelDisplayName"))
                    .or_else(|| r.get("model"))
                    .and_then(Value::as_str)
            })
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|m| friendly_model_display_name(m, &[]));

    let label = match action {
        "title" => {
            if running {
                "正在命名蜂群"
            } else {
                "已命名蜂群"
            }
        }
        "add" => {
            if running {
                "正在创建蜂群成员"
            } else {
                "已创建蜂群成员"
            }
        }
        "kill" => {
            if running {
                "正在移除蜂群成员"
            } else {
                "已移除蜂群成员"
            }
        }
        "model" => {
            if running {
                "正在切换成员模型"
            } else {
                "已切换成员模型"
            }
        }
        "status" => {
            if running {
                "正在查看蜂群状态"
            } else {
                "已查看蜂群状态"
            }
        }
        "models" => {
            if running {
                "正在获取蜂群模型"
            } else {
                "已获取蜂群模型"
            }
        }
        "channel" => {
            if running {
                "正在更新蜂群频道"
            } else {
                "已更新蜂群频道"
            }
        }
        _ => {
            if running {
                "正在执行蜂群操作"
            } else {
                "蜂群操作"
            }
        }
    };

    let target = match action {
        "title" => title.unwrap_or("").to_owned(),
        "add" => {
            let mut parts = Vec::new();
            if let Some(n) = name {
                parts.push(format!("@{n}"));
            }
            if let Some(cnt) = args.and_then(|a| a.get("n").and_then(Value::as_u64))
                && cnt > 1
            {
                parts.push(format!("×{cnt}"));
            }
            if let Some(tasks) = args.and_then(|a| a.get("tasks").and_then(Value::as_array))
                && !tasks.is_empty()
            {
                parts.push(format!("({})", tasks.len()));
            }
            if let Some(ref m) = model {
                parts.push(format!("· {m}"));
            }
            parts.join(" ")
        }
        "kill" => name.map(|n| format!("@{n}")).unwrap_or_default(),
        "model" => {
            let mut parts = Vec::new();
            if let Some(n) = name {
                parts.push(format!("@{n}"));
            }
            if let Some(ref m) = model {
                parts.push(format!("→ {m}"));
            }
            parts.join(" ")
        }
        "channel" => {
            let mut parts = Vec::new();
            if let Some(op) = args
                .and_then(|a| a.get("op").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(op.to_owned());
            }
            if let Some(ch) = args
                .and_then(|a| a.get("channel").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(format!("#{ch}"));
            }
            parts.join(" ")
        }
        _ => String::new(),
    };

    let mut obj = json!({
        "t": "tool",
        "kind": "agent",
        "tool": "Swarm",
        "label": label,
        "target": truncate_chars(&target, 120),
        "status": status,
    });
    if let Some(raw) = result_str.filter(|s| !s.trim().is_empty()) {
        obj["output"] = json!(format_swarm_tool_output(action, result_json, raw));
    }
    obj
}

fn build_swarm_board_tool_item(
    is_wait: bool,
    args: Option<&Value>,
    result_str: Option<&str>,
    status: &str,
) -> Value {
    let running = status == "running";
    let label = if is_wait {
        if running {
            "正在等待蜂群留言板"
        } else {
            "已等待蜂群留言板"
        }
    } else if running {
        "正在查看蜂群留言板"
    } else {
        "已查看蜂群留言板"
    };
    let mut parts = Vec::new();
    if let Some(ch) = args
        .and_then(|a| a.get("channel").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "main")
    {
        parts.push(format!("#{ch}"));
    }
    if let Some(since) = args.and_then(|a| {
        a.get("since")
            .and_then(|v| v.as_u64().or_else(|| v.as_str()?.trim().parse().ok()))
    }) {
        parts.push(format!("#{since}+"));
    }
    let target = parts.join(" ");
    let mut obj = json!({
        "t": "tool",
        "kind": "message",
        "tool": "SwarmBoard",
        "label": label,
        "target": truncate_chars(&target, 120),
        "status": status,
    });
    if let Some(raw) = result_str.filter(|s| !s.trim().is_empty()) {
        obj["output"] = json!(format_swarm_board_output(raw));
    }
    obj
}

fn build_send_message_tool_item(
    args: Option<&Value>,
    result_str: Option<&str>,
    summary: Option<&str>,
    status: &str,
) -> Value {
    let running = status == "running";
    let label = if running {
        "正在发送蜂群消息"
    } else {
        "已发送蜂群消息"
    };
    let body = args
        .and_then(|a| {
            a.get("text")
                .or_else(|| a.get("Message"))
                .or_else(|| a.get("message"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let (target, output) = match body {
        Some(msg) => {
            let collapsed = msg.split_whitespace().collect::<Vec<_>>().join(" ");
            let out = if status == "failed" {
                result_str.or(Some(msg))
            } else {
                Some(msg)
            };
            (truncate_chars(&collapsed, 120), out)
        }
        None => (
            truncate_chars(summary.unwrap_or("蜂群留言板"), 120),
            result_str,
        ),
    };

    let mut obj = json!({
        "t": "tool",
        "kind": "message",
        "tool": "SendMessage",
        "label": label,
        "target": target,
        "status": status,
    });
    if let Some(out) = output.filter(|s| !s.trim().is_empty()) {
        obj["output"] = json!(truncate_chars(out, MAX_TOOL_OUTPUT_CHARS));
    }
    obj
}

fn steps_to_mobile_items_inner(
    steps: &[Value],
    project_path: &str,
    live: bool,
    swarm: Option<&SwarmProjection>,
    is_worker_child: bool,
    user_images: Option<&HashMap<usize, Vec<Value>>>,
) -> Vec<Value> {
    let mut items = Vec::new();
    let total = steps.len();

    let mut planner_calls_by_id: HashMap<String, PlannerToolCallInfo> = HashMap::new();
    let mut pending_planner_calls: VecDeque<PlannerToolCallInfo> = VecDeque::new();
    let mut emitted_workers: HashSet<String> = HashSet::new();

    // Non-brief, non-coordinator board posts pending chronological emission in main timeline
    let mut pending_board_msgs: VecDeque<&crate::swarm::MobileSwarmMessage> = if !is_worker_child {
        swarm
            .map(|s| {
                let mut list: Vec<&crate::swarm::MobileSwarmMessage> = s
                    .board_messages
                    .iter()
                    .filter(|m| {
                        !m.is_brief
                            && !m.agent.eq_ignore_ascii_case("coordinator")
                            && !m.text.trim().is_empty()
                    })
                    .collect();
                list.sort_by_key(|m| m.seq);
                VecDeque::from(list)
            })
            .unwrap_or_default()
    } else {
        VecDeque::new()
    };

    let board_tz_offset_secs = swarm.map_or(0, |s| s.board_tz_offset_secs);
    let canonical_by_lower: HashMap<String, String> = swarm
        .map(|s| {
            s.workers
                .iter()
                .map(|w| (w.name.to_ascii_lowercase(), w.name.clone()))
                .collect()
        })
        .unwrap_or_default();

    let flush_board_up_to = |up_to_seq: u64,
                             queue: &mut VecDeque<&crate::swarm::MobileSwarmMessage>,
                             out: &mut Vec<Value>| {
        while let Some(&front) = queue.front() {
            if front.seq <= up_to_seq {
                queue.pop_front();
                out.push(encode_board_message_card(
                    front,
                    board_tz_offset_secs,
                    &canonical_by_lower,
                ));
            } else {
                break;
            }
        }
    };

    for (idx, step) in steps.iter().enumerate() {
        let is_last = idx + 1 == total;
        let step_type = step.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(
            step_type,
            "CORTEX_STEP_TYPE_CHECKPOINT"
                | "CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE"
                | "CORTEX_STEP_TYPE_CONVERSATION_HISTORY"
                | "CORTEX_STEP_TYPE_KNOWLEDGE_ARTIFACTS"
                | "CORTEX_STEP_TYPE_TASK_BOUNDARY"
                | "CORTEX_STEP_TYPE_SYSTEM_MESSAGE"
        ) {
            continue;
        }

        // 1. User message (restoring structured `/swarm` slash commands and inline/file image attachments)
        if step.get("userInput").is_some() {
            let text = extract_user_text_from_step(step);
            let imgs = match user_images {
                Some(map) => map.get(&idx).cloned().unwrap_or_default(),
                None => extract_inline_user_images_sync(step, &text),
            };
            let is_worker_system_msg =
                is_worker_child && text.trim_start().starts_with("<SYSTEM_MESSAGE>");
            if (!text.is_empty() || !imgs.is_empty()) && !is_worker_system_msg {
                let mut obj = json!({
                    "t": "user",
                    "text": text,
                });
                if !imgs.is_empty() {
                    obj["images"] = json!(imgs);
                }
                items.push(obj);
            }
            continue;
        }

        // 2. Planner response (thinking + assistant text + remember toolCalls for subsequent generic steps)
        if let Some(planner) = step.get("plannerResponse").and_then(Value::as_object) {
            if let Some(tool_calls) = planner.get("toolCalls").and_then(Value::as_array)
                && !tool_calls.is_empty()
            {
                pending_planner_calls.clear();
                for call in tool_calls {
                    let Some(name) = call
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let id = call
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let args = call
                        .get("argumentsJson")
                        .and_then(parse_json_value_arg)
                        .or_else(|| call.get("arguments").and_then(parse_json_value_arg));
                    let info = PlannerToolCallInfo {
                        id: id.clone(),
                        name: name.to_owned(),
                        args,
                    };
                    if let Some(call_id) = id {
                        planner_calls_by_id.insert(call_id, info.clone());
                    }
                    pending_planner_calls.push_back(info);
                }
            }

            let response_text = planner
                .get("modifiedResponse")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    planner
                        .get("response")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                });
            let thinking = planner
                .get("thinking")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(thought) = thinking {
                // BaoCode Mobile marks ThinkingItem.streaming = (seconds == null)
                let still_thinking = live
                    && is_last
                    && response_text.is_none()
                    && step_status_to_mobile(step) == "running";
                let mut t_obj = json!({
                    "t": "thinking",
                    "text": thought,
                    "tokens": if still_thinking { 0 } else { (thought.chars().count() / 3).max(1) },
                });
                if !still_thinking {
                    let secs = parse_duration_seconds(planner.get("thinkingDuration"))
                        .unwrap_or_else(|| ((thought.chars().count() / 80).max(1)) as u64);
                    t_obj["seconds"] = json!(secs);
                }
                items.push(t_obj);
            }
            if let Some(reply) = response_text {
                let cleaned = sanitize_mobile_assistant_text(reply, live && is_last);
                if !cleaned.trim().is_empty() {
                    items.push(json!({
                        "t": "text",
                        "text": cleaned,
                    }));
                }
            }
            continue;
        }

        // 3. Agentic notifyUser final reply
        if let Some(notify) = step.get("notifyUser").and_then(Value::as_object) {
            let msg = notify
                .get("notificationContent")
                .or_else(|| notify.get("message"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(text) = msg {
                let cleaned = sanitize_mobile_assistant_text(text, false);
                if !cleaned.trim().is_empty() {
                    items.push(json!({
                        "t": "text",
                        "text": cleaned,
                    }));
                }
            }
            continue;
        }

        // 4. Error step -> notice item
        if step_type == "CORTEX_STEP_TYPE_ERROR_MESSAGE" || step.get("errorMessage").is_some() {
            let err_text = step
                .pointer("/errorMessage/error/userErrorMessage")
                .or_else(|| step.pointer("/errorMessage/error/shortError"))
                .or_else(|| step.pointer("/errorMessage/error/message"))
                .or_else(|| step.pointer("/errorMessage/message"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(text) = err_text {
                items.push(json!({
                    "t": "notice",
                    "kind": "error",
                    "text": text,
                }));
            }
            continue;
        }

        // 5. Swarm-aware tool & agent projection + legacy/generic tool calls
        if let Some(projected) = step_to_mobile_items_or_swarm(
            step,
            project_path,
            swarm,
            is_worker_child,
            &planner_calls_by_id,
            &mut pending_planner_calls,
            &mut emitted_workers,
            &mut pending_board_msgs,
            &flush_board_up_to,
        ) {
            items.extend(projected);
        }
    }

    // Main timeline tail projections:
    // 1. Any workers not directly emitted at coordinator `swarm(action:"add")` steps (e.g. helper workers)
    if !is_worker_child
        && let Some(proj) = swarm
    {
        for worker in &proj.workers {
            let key = worker.name.to_ascii_lowercase();
            if emitted_workers.insert(key) {
                items.push(encode_agent_item(worker));
            }
        }
    }
    // 2. Remaining non-brief worker board posts (including latest disk posts not yet `read_board`'d)
    while let Some(msg) = pending_board_msgs.pop_front() {
        items.push(encode_board_message_card(
            msg,
            board_tz_offset_secs,
            &canonical_by_lower,
        ));
    }

    items
}

fn typed_step_matches_planner_call(step: &Value, call_name: &str) -> bool {
    let lower = clean_tool_name(call_name).to_ascii_lowercase();
    if step.get("runCommand").is_some() {
        return lower.contains("run_command") || lower.contains("run_checks") || lower == "bash";
    }
    if step.get("viewFile").is_some() || step.get("readFile").is_some() {
        return lower.contains("read_file")
            || lower.contains("view_file")
            || lower.contains("read_slices")
            || lower.contains("quick_outline");
    }
    if step.get("replaceFileContent").is_some()
        || step.get("multiReplaceFileContent").is_some()
        || step.get("writeToFile").is_some()
        || step.get("codeAction").is_some()
        || step.get("editFile").is_some()
    {
        return lower.contains("edit") || lower.contains("write") || lower.contains("replace");
    }
    if step.get("grepSearch").is_some() {
        return lower.contains("grep") || lower.contains("search");
    }
    if step.get("findByName").is_some() {
        return lower.contains("find") || lower.contains("glob");
    }
    if step.get("listDir").is_some() {
        return lower.contains("list_dir");
    }
    if step.get("searchWeb").is_some() || step.get("readUrlContent").is_some() {
        return lower.contains("web") || lower.contains("url") || lower.contains("fetch");
    }
    if step.get("mcpTool").is_some() {
        return lower.contains("mcp");
    }
    false
}

fn is_typed_legacy_tool_step(step: &Value) -> bool {
    step.get("runCommand").is_some()
        || step.get("viewFile").is_some()
        || step.get("readFile").is_some()
        || step.get("replaceFileContent").is_some()
        || step.get("multiReplaceFileContent").is_some()
        || step.get("writeToFile").is_some()
        || step.get("codeAction").is_some()
        || step.get("editFile").is_some()
        || step.get("grepSearch").is_some()
        || step.get("findByName").is_some()
        || step.get("listDir").is_some()
        || step.get("searchWeb").is_some()
        || step.get("readUrlContent").is_some()
        || step.get("mcpTool").is_some()
}

fn is_swarm_or_subagent_tool_name(call_name: &str) -> bool {
    matches!(
        clean_tool_name(call_name).to_ascii_lowercase().as_str(),
        "swarm"
            | "read_board"
            | "swarm_wait"
            | "post_message"
            | "send_message"
            | "invoke_subagent"
            | "start_subagent"
    )
}

#[allow(clippy::too_many_arguments)]
fn step_to_mobile_items_or_swarm<F>(
    step: &Value,
    project_path: &str,
    swarm: Option<&SwarmProjection>,
    is_worker_child: bool,
    planner_calls_by_id: &HashMap<String, PlannerToolCallInfo>,
    pending_planner_calls: &mut VecDeque<PlannerToolCallInfo>,
    emitted_workers: &mut HashSet<String>,
    pending_board_msgs: &mut VecDeque<&crate::swarm::MobileSwarmMessage>,
    flush_board_up_to: &F,
) -> Option<Vec<Value>>
where
    F: Fn(u64, &mut VecDeque<&crate::swarm::MobileSwarmMessage>, &mut Vec<Value>),
{
    let status = step_status_to_mobile(step);

    // Check if this step is a Swarm / SwarmBoard / SendMessage / Subagent generic tool step
    let explicit_name = step
        .pointer("/metadata/toolCall/name")
        .or_else(|| step.pointer("/mcpToolCall/toolName"))
        .or_else(|| step.pointer("/generic/toolCall/name"))
        .or_else(|| step.pointer("/generic/toolName"))
        .or_else(|| step.pointer("/generic/name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let explicit_call_id = step
        .pointer("/metadata/toolCall/id")
        .or_else(|| step.pointer("/generic/toolCall/id"))
        .or_else(|| step.pointer("/generic/callId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let result_str = extract_generic_result_str(step);
    let result_json = result_str.and_then(|raw| serde_json::from_str::<Value>(raw).ok());

    let is_generic_step = step.get("generic").is_some()
        || step.get("type").and_then(Value::as_str) == Some("CORTEX_STEP_TYPE_GENERIC");

    // Resolve paired planner tool call (for name and/or args fallback)
    let paired_planner: Option<PlannerToolCallInfo> = if let Some(cid) = explicit_call_id {
        if let Some(pos) = pending_planner_calls
            .iter()
            .position(|c| c.id.as_deref() == Some(cid))
        {
            pending_planner_calls.remove(pos)
        } else {
            planner_calls_by_id.get(cid).cloned()
        }
    } else if let Some(name) = explicit_name {
        let clean = clean_tool_name(name);
        pending_planner_calls
            .iter()
            .position(|c| clean_tool_name(&c.name).eq_ignore_ascii_case(clean))
            .and_then(|pos| pending_planner_calls.remove(pos))
    } else if is_typed_legacy_tool_step(step) {
        // Consume the matching non-generic call from the parallel planner batch so subsequent
        // generic Swarm steps do not accidentally pair with an earlier read_file / run_command call.
        if let Some(pos) = pending_planner_calls
            .iter()
            .position(|c| typed_step_matches_planner_call(step, &c.name))
        {
            let _ = pending_planner_calls.remove(pos);
        }
        None
    } else if is_generic_step {
        // Infer tool name from result JSON first so we match the right pending planner call
        let inferred_from_res = infer_swarm_tool_from_result(result_json.as_ref());
        if let Some(inferred) = inferred_from_res {
            pending_planner_calls
                .iter()
                .position(|c| {
                    let cn = clean_tool_name(&c.name);
                    cn.eq_ignore_ascii_case(inferred)
                        || (inferred == "read_board" && cn.eq_ignore_ascii_case("swarm_wait"))
                })
                .and_then(|pos| pending_planner_calls.remove(pos))
        } else if let Some(pos) = pending_planner_calls
            .iter()
            .position(|c| is_swarm_or_subagent_tool_name(&c.name))
        {
            // Running generic Swarm call without result yet: prefer matching Swarm/subagent call
            pending_planner_calls.remove(pos)
        } else {
            pending_planner_calls.pop_front()
        }
    } else {
        None
    };

    let resolved_name_owned = explicit_name
        .map(str::to_owned)
        .or_else(|| paired_planner.as_ref().map(|p| p.name.clone()))
        .or_else(|| infer_swarm_tool_from_result(result_json.as_ref()).map(str::to_owned));

    if let Some(ref raw_name) = resolved_name_owned {
        let clean = clean_tool_name(raw_name).to_ascii_lowercase();
        let args = [
            "/metadata/toolCall/argumentsJson",
            "/generic/toolCall/argumentsJson",
            "/generic/argumentsJson",
            "/mcpToolCall/argumentsJson",
            "/generic/arguments",
            "/generic/args",
            "/generic/input",
            "/generic/toolCall/arguments",
            "/generic/call/arguments",
        ]
        .into_iter()
        .find_map(|ptr| step.pointer(ptr).and_then(parse_json_value_arg))
        .or_else(|| paired_planner.as_ref().and_then(|p| p.args.clone()));

        let summary = args
            .as_ref()
            .and_then(|v| v.get("toolSummary").and_then(Value::as_str))
            .or_else(|| step.pointer("/metadata/toolCallSummary").and_then(Value::as_str))
            .or_else(|| step.pointer("/generic/summary").and_then(Value::as_str));

        match clean.as_str() {
            "swarm" => {
                let is_add = args
                    .as_ref()
                    .and_then(|a| a.get("action").and_then(Value::as_str))
                    == Some("add")
                    || (result_json
                        .as_ref()
                        .and_then(|r| r.get("status").and_then(Value::as_str))
                        == Some("added")
                        && result_json
                            .as_ref()
                            .and_then(|r| r.get("open_board").and_then(Value::as_str))
                            .is_some_and(|s| s.contains("sidecar://swarm/")));
                let add_failed = status == "failed"
                    || (status != "running"
                        && result_json.as_ref().is_some_and(|r| {
                            r.get("status").and_then(Value::as_str) != Some("added")
                        }));

                if is_add && !add_failed && !is_worker_child {
                    let added = extract_swarm_add_workers(args.as_ref(), result_json.as_ref());
                    if !added.is_empty() {
                        let mut emitted = Vec::new();
                        for (name, prompt, model) in added {
                            let key = name.to_ascii_lowercase();
                            if !emitted_workers.insert(key) {
                                continue;
                            }
                            if let Some(worker) = swarm.and_then(|s| {
                                s.workers
                                    .iter()
                                    .find(|w| w.name.eq_ignore_ascii_case(&name))
                            }) {
                                emitted.push(encode_agent_item(worker));
                            } else {
                                let fallback_worker = ProjectedSwarmWorker {
                                    id: format!("{SWARM_WORKER_ID_PREFIX}{name}"),
                                    name,
                                    status: if status == "running" {
                                        "running"
                                    } else {
                                        "succeeded"
                                    },
                                    is_running: status == "running",
                                    model: model.map(|m| friendly_model_display_name(&m, &[])),
                                    prompt,
                                    tool_uses: None,
                                    activity: None,
                                    started_at_ms: None,
                                    duration_ms: None,
                                    result: None,
                                    summary: None,
                                    children: Vec::new(),
                                };
                                emitted.push(encode_agent_item(&fallback_worker));
                            }
                        }
                        if !emitted.is_empty() {
                            return Some(emitted);
                        }
                    }
                }
                return Some(vec![build_swarm_tool_item(
                    args.as_ref(),
                    result_json.as_ref(),
                    result_str,
                    status,
                )]);
            }
            "read_board" | "swarm_wait" => {
                let mut out = Vec::new();
                if !is_worker_child
                    && let Some(anchor_seq) =
                        infer_swarm_board_anchor_seq(args.as_ref(), result_json.as_ref())
                {
                    flush_board_up_to(anchor_seq, pending_board_msgs, &mut out);
                }
                out.push(build_swarm_board_tool_item(
                    clean == "swarm_wait",
                    args.as_ref(),
                    result_str,
                    status,
                ));
                return Some(out);
            }
            "post_message" | "send_message" => {
                return Some(vec![build_send_message_tool_item(
                    args.as_ref(),
                    result_str,
                    summary,
                    status,
                )]);
            }
            "invoke_subagent" | "start_subagent" => {
                let target = args
                    .as_ref()
                    .and_then(|a| {
                        a.get("Role")
                            .or_else(|| a.get("role"))
                            .and_then(Value::as_str)
                    })
                    .or(summary)
                    .unwrap_or("Subagent");
                let mut obj = json!({
                    "t": "tool",
                    "kind": "agent",
                    "tool": "Agent",
                    "target": truncate_chars(target, 120),
                    "status": status,
                });
                if let Some(raw) = result_str.filter(|s| !s.trim().is_empty()) {
                    obj["output"] = json!(truncate_chars(raw, MAX_TOOL_OUTPUT_CHARS));
                }
                return Some(vec![obj]);
            }
            _ => {}
        }
    }

    step_to_mobile_tool_item(step, project_path).map(|item| vec![item])
}

fn infer_swarm_tool_from_result(result_json: Option<&Value>) -> Option<&'static str> {
    let res = result_json?.as_object()?;
    if let Some(status) = res.get("status").and_then(Value::as_str) {
        if status == "added"
            && res
                .get("open_board")
                .and_then(Value::as_str)
                .is_some_and(|s| s.contains("sidecar://swarm/"))
        {
            return Some("swarm");
        }
        if matches!(status, "killed" | "titled" | "switched" | "model_switched")
            && (res.contains_key("name")
                || res.contains_key("title")
                || res.contains_key("model")
                || res.contains_key("conversation_id"))
        {
            return Some("swarm");
        }
        if status == "posted" && res.contains_key("seq") {
            return Some("post_message");
        }
    }
    if res.get("head").is_some() && res.get("messages").is_some_and(Value::is_array) {
        return Some("read_board");
    }
    if (res.get("members").is_some_and(Value::is_array)
        || res.get("roster").is_some_and(Value::is_array))
        && res.get("head").is_none()
    {
        return Some("swarm");
    }
    None
}

fn is_next_button_only_line(line: &str) -> bool {
    let mut rest = line.trim();
    if rest.is_empty() {
        return false;
    }
    let mut count = 0usize;
    while !rest.is_empty() {
        let Some(after_prefix) = rest.strip_prefix("[next-button:") else {
            return false;
        };
        let Some(close_idx) = after_prefix.find(']') else {
            return false;
        };
        if after_prefix[..close_idx].trim().is_empty() {
            return false;
        }
        count += 1;
        rest = after_prefix[close_idx + 1..].trim_start();
    }
    count > 0
}

fn strip_next_button_tags(raw: &str, streaming: bool) -> String {
    if raw.is_empty() || !raw.contains("[next-button:") {
        return raw.to_owned();
    }
    let normalized = raw.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut in_fence = false;
    for line in &lines {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
        }
    }
    if in_fence {
        return raw.to_owned();
    }
    let mut end = lines.len();
    while end > 0 && lines[end - 1].trim().is_empty() {
        end -= 1;
    }
    if end == 0 {
        return raw.to_owned();
    }
    let last_line = lines[end - 1];
    if is_next_button_only_line(last_line) {
        let mut body_end = end - 1;
        while body_end > 0 && lines[body_end - 1].trim().is_empty() {
            body_end -= 1;
        }
        return lines[..body_end].join("\n");
    }
    if streaming && let Some(pos) = last_line.find("[next-button:") {
        let cleaned_last = last_line[..pos].trim_end();
        let mut out_lines: Vec<&str> = lines[..end - 1].to_vec();
        if !cleaned_last.is_empty() {
            out_lines.push(cleaned_last);
        } else {
            while out_lines.last().is_some_and(|l| l.trim().is_empty()) {
                out_lines.pop();
            }
        }
        return out_lines.join("\n");
    }
    raw.to_owned()
}

fn strip_sidecar_markdown_links_from_line(line: &str) -> (String, bool) {
    if !line.contains("sidecar://") {
        return (line.to_owned(), false);
    }
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    let mut removed = false;
    while i < bytes.len() {
        if bytes[i] == b'['
            && let Some(close_bracket_rel) = line[i + 1..].find("](")
        {
            let paren_start = i + 1 + close_bracket_rel + 2;
            if let Some(close_paren_rel) = line[paren_start..].find(')') {
                let url = line[paren_start..paren_start + close_paren_rel].trim();
                if url.starts_with("sidecar://") {
                    i = paren_start + close_paren_rel + 1;
                    removed = true;
                    continue;
                }
            }
        }
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, removed)
}

fn strip_desktop_only_links(raw: &str) -> String {
    if raw.is_empty() || !raw.contains("sidecar://") {
        return raw.to_owned();
    }
    let normalized = raw.replace("\r\n", "\n");
    let mut in_fence = false;
    let mut out_lines: Vec<String> = Vec::new();
    for line in normalized.split('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            out_lines.push(line.to_owned());
            continue;
        }
        if in_fence {
            out_lines.push(line.to_owned());
            continue;
        }
        let (cleaned, removed) = strip_sidecar_markdown_links_from_line(line);
        if removed {
            let residual = cleaned
                .trim()
                .trim_matches(|c: char| matches!(c, '-' | '•' | '·' | '>' | ':' | '：' | '|' | '—'));
            if residual.trim().is_empty() {
                continue;
            }
            out_lines.push(cleaned.trim_end().to_owned());
        } else {
            out_lines.push(cleaned);
        }
    }
    while out_lines.last().is_some_and(|l| l.trim().is_empty()) {
        out_lines.pop();
    }
    out_lines.join("\n")
}

fn sanitize_mobile_assistant_text(raw: &str, streaming: bool) -> String {
    let without_buttons = strip_next_button_tags(raw, streaming);
    strip_desktop_only_links(&without_buttons)
}

fn extract_data_url_mime_and_b64(data_url: &str) -> Option<(String, String)> {
    let trimmed = data_url.trim();
    let rest = trimmed
        .strip_prefix("data:")
        .or_else(|| trimmed.strip_prefix("DATA:"))?;
    let (meta, payload) = rest.split_once(',')?;
    let meta_lower = meta.to_ascii_lowercase();
    let mime = meta_lower.strip_suffix(";base64")?.trim();
    if !mime.starts_with("image/") {
        return None;
    }
    let compact: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return None;
    }
    Some((mime.to_owned(), compact))
}

fn extract_image_ref_numbers(text: &str) -> Vec<usize> {
    let mut nums = Vec::new();
    let mut rest = text;
    while let Some(pos) = rest.find("[Image #") {
        let after = &rest[pos + "[Image #".len()..];
        let Some(end) = after.find(']') else {
            break;
        };
        if let Ok(n) = after[..end].trim().parse::<usize>()
            && n > 0
            && !nums.contains(&n)
        {
            nums.push(n);
        }
        rest = &after[end + 1..];
    }
    nums
}

fn align_image_number(
    parsed_index: usize,
    pos: usize,
    total_images: usize,
    ref_numbers: &[usize],
) -> usize {
    if ref_numbers.len() == total_images
        && let Some(&aligned) = ref_numbers.get(pos)
    {
        return aligned;
    }
    if parsed_index > 0 {
        parsed_index
    } else {
        pos + 1
    }
}

fn encode_mobile_user_image(mime: &str, b64: &str, name: &str, number: usize) -> Value {
    let mut obj = json!({
        "data": b64,
        "type": mime,
        "n": number,
    });
    if !name.trim().is_empty() {
        obj["name"] = json!(name.trim());
    }
    obj
}

fn extract_inline_user_images_sync(step: &Value, text: &str) -> Vec<Value> {
    let history_imgs = chat::user_input_images(step);
    if history_imgs.is_empty() {
        return Vec::new();
    }
    let ref_numbers = extract_image_ref_numbers(text);
    let mut out = Vec::with_capacity(history_imgs.len());
    for (pos, img) in history_imgs.iter().enumerate() {
        if let Some((mime, b64)) = extract_data_url_mime_and_b64(&img.data_url) {
            let num = align_image_number(img.index, pos, history_imgs.len(), &ref_numbers);
            out.push(encode_mobile_user_image(&mime, &b64, &img.name, num));
        }
    }
    out
}

fn extract_user_text_from_step(step: &Value) -> String {
    if let Some(reconstructed) = crate::chat::user_input_text(step) {
        let trimmed = reconstructed.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    let Some(user_input) = step.get("userInput").and_then(Value::as_object) else {
        return String::new();
    };
    if let Some(items) = user_input.get("items").and_then(Value::as_array) {
        let mut parts = Vec::new();
        for item in items {
            if let Some(t) = item.get("text").and_then(Value::as_str)
                && !t.trim().is_empty()
            {
                parts.push(t.trim().to_owned());
            }
        }
        if !parts.is_empty() {
            return parts.join("\n");
        }
    }
    user_input
        .get("userResponse")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned()
}

fn step_status_to_mobile(step: &Value) -> &'static str {
    let raw = step.get("status").and_then(Value::as_str).unwrap_or("");
    let upper = raw.to_ascii_uppercase();
    if upper.contains("ERROR") || upper.contains("FAILED") || upper.contains("CANCEL") {
        "failed"
    } else if upper.contains("DONE") || upper.contains("COMPLETE") || upper.contains("SUCCESS") {
        "succeeded"
    } else {
        "running"
    }
}

fn step_to_mobile_tool_item(step: &Value, project_path: &str) -> Option<Value> {
    let status = step_status_to_mobile(step);

    if let Some(cmd) = step.get("runCommand").and_then(Value::as_object) {
        let target = cmd
            .get("commandLine")
            .or_else(|| cmd.get("proposedCommandLine"))
            .and_then(Value::as_str)
            .unwrap_or("执行命令")
            .to_owned();
        let detail = cmd.get("cwd").and_then(Value::as_str).map(str::to_owned);
        let output = cmd
            .get("combinedOutput")
            .and_then(|v| v.get("full").or(Some(v)))
            .and_then(Value::as_str)
            .map(|s| truncate_chars(s, MAX_TOOL_OUTPUT_CHARS));
        let mut obj = json!({
            "t": "tool",
            "kind": "command",
            "target": target,
            "status": status,
            "tool": "runCommand",
        });
        if let Some(d) = detail {
            obj["detail"] = json!(d);
        }
        if let Some(o) = output.filter(|s| !s.is_empty()) {
            obj["output"] = json!(o);
        }
        return Some(obj);
    }

    if let Some(view) = step.get("viewFile").and_then(Value::as_object) {
        let path = view
            .get("absolutePathUri")
            .or_else(|| view.get("path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim_start_matches("file://");
        if path.is_empty() {
            return None;
        }
        let rel = relative_to_project(project_path, path);
        return Some(json!({
            "t": "tool",
            "kind": "read",
            "target": path_basename(path),
            "path": rel,
            "status": status,
            "tool": "viewFile",
        }));
    }

    if let Some(edit) = step
        .get("replaceFileContent")
        .or_else(|| step.get("multiReplaceFileContent"))
        .or_else(|| step.get("writeToFile"))
        .and_then(Value::as_object)
    {
        let path = edit
            .get("targetFile")
            .or_else(|| edit.get("absolutePathUri"))
            .or_else(|| edit.get("path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim_start_matches("file://");
        if path.is_empty() {
            return None;
        }
        let rel = relative_to_project(project_path, path);
        return Some(json!({
            "t": "tool",
            "kind": "edit",
            "target": path_basename(path),
            "path": rel,
            "status": status,
            "tool": "editFile",
        }));
    }

    if let Some(grep) = step.get("grepSearch").and_then(Value::as_object) {
        let query = grep.get("query").and_then(Value::as_str).unwrap_or("");
        return Some(json!({
            "t": "tool",
            "kind": "search",
            "target": if query.is_empty() { "搜索代码" } else { query },
            "status": status,
            "tool": "grepSearch",
        }));
    }

    if let Some(find) = step.get("findByName").and_then(Value::as_object) {
        let pattern = find.get("pattern").and_then(Value::as_str).unwrap_or("*");
        return Some(json!({
            "t": "tool",
            "kind": "search",
            "target": pattern,
            "status": status,
            "tool": "findByName",
        }));
    }

    if let Some(web) = step
        .get("searchWeb")
        .or_else(|| step.get("readUrlContent"))
        .and_then(Value::as_object)
    {
        let target = web
            .get("query")
            .or_else(|| web.get("url"))
            .and_then(Value::as_str)
            .unwrap_or("网络查询");
        return Some(json!({
            "t": "tool",
            "kind": "web",
            "target": target,
            "status": status,
            "tool": "web",
        }));
    }

    if let Some(mcp) = step.get("mcpTool").and_then(Value::as_object) {
        let name = mcp
            .get("toolCall")
            .and_then(|v| v.get("name"))
            .and_then(Value::as_str)
            .or_else(|| mcp.get("serverName").and_then(Value::as_str))
            .unwrap_or("MCP 工具");
        return Some(json!({
            "t": "tool",
            "kind": "mcp",
            "target": name,
            "label": "MCP",
            "status": status,
            "tool": name,
        }));
    }

    if let Some(read) = step.get("readFile").and_then(Value::as_object) {
        let path = read
            .get("absolutePathUri")
            .or_else(|| read.get("path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim_start_matches("file://");
        if !path.is_empty() {
            return Some(json!({
                "t": "tool",
                "kind": "read",
                "target": path_basename(path),
                "path": relative_to_project(project_path, path),
                "status": status,
                "tool": "readFile",
            }));
        }
    }

    if let Some(code_act) = step
        .get("codeAction")
        .or_else(|| step.get("editFile"))
        .and_then(Value::as_object)
    {
        let path = code_act
            .get("targetFile")
            .or_else(|| code_act.get("path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim_start_matches("file://");
        if !path.is_empty() {
            return Some(json!({
                "t": "tool",
                "kind": "edit",
                "target": path_basename(path),
                "path": relative_to_project(project_path, path),
                "status": status,
                "tool": "editFile",
            }));
        }
    }

    if let Some(list_dir) = step.get("listDir").and_then(Value::as_object) {
        let dir = list_dir
            .get("directoryPath")
            .and_then(Value::as_str)
            .unwrap_or(".");
        return Some(json!({
            "t": "tool",
            "kind": "listDir",
            "target": path_basename(dir),
            "status": status,
            "tool": "listDir",
        }));
    }

    // Modern Antigravity LS v2.40+ generic tool call steps
    if let Some(raw_name) = step
        .pointer("/metadata/toolCall/name")
        .or_else(|| step.pointer("/mcpToolCall/toolName"))
        .or_else(|| step.pointer("/generic/toolCall/name"))
        .or_else(|| step.pointer("/generic/toolName"))
        .or_else(|| step.pointer("/generic/name"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        let lower = raw_name.trim().to_ascii_lowercase();
        if lower == "update_steps" || lower == "update_focus" {
            return None;
        }
        let args = [
            "/metadata/toolCall/argumentsJson",
            "/generic/toolCall/argumentsJson",
            "/generic/argumentsJson",
            "/mcpToolCall/argumentsJson",
        ]
        .into_iter()
        .find_map(|ptr| {
            step.pointer(ptr)
                .and_then(Value::as_str)
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
        });
        let path_arg = args.as_ref().and_then(|v| {
            v.get("Path")
                .or_else(|| v.get("path"))
                .or_else(|| v.get("targetFile"))
                .or_else(|| v.get("file_path"))
                .and_then(Value::as_str)
        });
        let cmd_arg = args.as_ref().and_then(|v| {
            v.get("CommandLine")
                .or_else(|| v.get("command"))
                .and_then(Value::as_str)
        });
        let query_arg = args.as_ref().and_then(|v| {
            v.get("query")
                .or_else(|| v.get("pattern"))
                .or_else(|| v.get("url"))
                .and_then(Value::as_str)
        });
        let summary = args
            .as_ref()
            .and_then(|v| v.get("toolSummary").and_then(Value::as_str))
            .or_else(|| step.pointer("/metadata/toolCallSummary").and_then(Value::as_str))
            .or_else(|| step.pointer("/generic/summary").and_then(Value::as_str));

        let (kind, target, rel_path) = if lower.contains("read_file")
            || lower.contains("read_slices")
            || lower.contains("view_file")
            || lower.contains("quick_outline")
        {
            let p = path_arg.unwrap_or("");
            (
                "read",
                if p.is_empty() {
                    summary.unwrap_or(raw_name).to_owned()
                } else {
                    path_basename(p)
                },
                (!p.is_empty()).then(|| relative_to_project(project_path, p)),
            )
        } else if lower.contains("edit") || lower.contains("write") || lower.contains("replace") {
            let p = path_arg.unwrap_or("");
            (
                "edit",
                if p.is_empty() {
                    summary.unwrap_or(raw_name).to_owned()
                } else {
                    path_basename(p)
                },
                (!p.is_empty()).then(|| relative_to_project(project_path, p)),
            )
        } else if lower.contains("run_command") || lower.contains("run_checks") || lower.contains("bash") {
            (
                "command",
                cmd_arg.or(summary).unwrap_or(raw_name).to_owned(),
                None,
            )
        } else if lower.contains("search") || lower.contains("grep") || lower.contains("find") || lower.contains("glob") {
            (
                "search",
                query_arg.or(summary).unwrap_or(raw_name).to_owned(),
                None,
            )
        } else if lower.contains("web") || lower.contains("url") || lower.contains("fetch") {
            (
                "web",
                query_arg.or(summary).unwrap_or(raw_name).to_owned(),
                None,
            )
        } else {
            let clean = raw_name.strip_prefix("default_api:").unwrap_or(raw_name);
            (
                "other",
                summary.or(path_arg).unwrap_or(clean).to_owned(),
                path_arg.map(|p| relative_to_project(project_path, p)),
            )
        };
        let mut obj = json!({
            "t": "tool",
            "kind": kind,
            "target": truncate_chars(&target, 120),
            "status": status,
            "tool": raw_name.strip_prefix("default_api:").unwrap_or(raw_name),
        });
        if let Some(rp) = rel_path.filter(|s| !s.is_empty()) {
            obj["path"] = json!(rp);
        }
        return Some(obj);
    }

    None
}

fn extract_pending_interaction(snapshot: &RawTrajectorySnapshot) -> Option<PendingInteractionEntry> {
    for (idx, step) in &snapshot.waiting_steps {
        if let Some(approval) = chat::pending_approval(&snapshot.trajectory_id, *idx, step) {
            let request_id = format!(
                "{}:{}:{}",
                approval.trajectory_id, approval.step_index, approval.variant
            );
            return Some(PendingInteractionEntry {
                request_id,
                approval,
            });
        }
    }
    for (idx, step) in snapshot.steps.iter().enumerate() {
        if step.get("status").and_then(Value::as_str) != Some(WAITING_STATUS) {
            continue;
        }
        if let Some(approval) = chat::pending_approval(&snapshot.trajectory_id, idx as u32, step) {
            let request_id = format!(
                "{}:{}:{}",
                approval.trajectory_id, approval.step_index, approval.variant
            );
            return Some(PendingInteractionEntry {
                request_id,
                approval,
            });
        }
    }
    None
}

fn encode_pending_interaction(entry: &PendingInteractionEntry) -> Value {
    let a = &entry.approval;
    if a.variant == "askQuestion"
        && let Some(questions) = a.questions.as_deref().filter(|q| !q.is_empty())
    {
        let encoded_qs: Vec<Value> = questions
            .iter()
            .map(|q| {
                let opts: Vec<Value> = q
                    .options
                    .iter()
                    .map(|o| json!({ "label": o.text }))
                    .collect();
                let mut q_obj = json!({
                    "prompt": q.question,
                    "options": opts,
                });
                if q.is_multi_select {
                    q_obj["multiple"] = json!(true);
                }
                q_obj["other"] = json!("其他");
                q_obj
            })
            .collect();
        return json!({
            "t": "question",
            "id": entry.request_id,
            "title": a.detail.as_deref().unwrap_or("代理需要你的确认"),
            "questions": encoded_qs,
        });
    }

    let is_builtin_browser_mcp = a
        .mcp_server
        .as_deref()
        .is_some_and(|s| s.eq_ignore_ascii_case(BROWSER_MCP_SERVER_NAME));
    let title = match a.variant.as_str() {
        "runCommand" => "允许执行命令？",
        "sendCommandInput" => "允许向终端发送输入？",
        "runExtensionCode" => "允许执行扩展代码？",
        "filePermission" => "允许访问文件？",
        "permission" => {
            if is_builtin_browser_mcp {
                "允许 AI 操控浏览器？"
            } else {
                "允许执行权限操作？"
            }
        }
        "mcp" => {
            if is_builtin_browser_mcp {
                "允许 AI 操控浏览器？"
            } else {
                "允许调用 MCP 工具？"
            }
        }
        "openBrowserUrl" => "允许浏览器打开网址？",
        "executeBrowserJavascript" => "允许在浏览器中执行 JavaScript？",
        "captureBrowserScreenshot" => "允许截取浏览器画面？",
        "clickBrowserPixel" => "允许点击浏览器页面？",
        "browserAction" => "允许执行浏览器操作？",
        "openBrowserSetup" | "confirmBrowserSetup" => "允许配置浏览器环境？",
        "readUrlContent" => "允许读取网页内容？",
        "deploy" => "允许执行部署？",
        _ => "需要你的确认",
    };

    let browser_decision =
        evaluate_approval_decision(a, "auto_safe", ApprovalDecisionOptions::default());

    let mut obj = json!({
        "t": "approval",
        "id": entry.request_id,
        "title": title,
        "tool": a.mcp_tool.as_deref().unwrap_or(&a.variant),
    });
    if let Some(ref srv) = a.mcp_server {
        obj["mcpServer"] = json!(srv);
    }
    if let Some(ref tool) = a.mcp_tool {
        obj["mcpTool"] = json!(tool);
    }
    if let Some(ref url) = a.target_url {
        obj["targetUrl"] = json!(url);
    }

    let summary_text = {
        let mut parts: Vec<String> = Vec::new();
        if let Some(ref srv) = a.mcp_server {
            if let Some(ref tool) = a.mcp_tool {
                parts.push(format!("{srv} / {tool}"));
            } else {
                parts.push(srv.clone());
            }
        } else if let Some(ref tool) = a.mcp_tool {
            parts.push(tool.clone());
        }
        if let Some(ref url) = a.target_url {
            parts.push(url.clone());
        }
        if parts.is_empty() {
            a.detail.clone()
        } else {
            Some(parts.join(" — "))
        }
    };

    if a.command_line.is_none()
        && let Some(ref reason) = summary_text
    {
        obj["reason"] = json!(reason);
    }
    if browser_decision.supports_browser_session_auto_allow {
        obj["always"] = json!("本会话浏览器全自动放行");
        obj["supportsBrowserSessionAutoAllow"] = json!(true);
    } else if a.supports_scope {
        obj["always"] = json!("本会话始终允许");
    }
    if let Some(ref cmd) = a.command_line {
        let mut preview = json!({
            "t": "command",
            "command": cmd,
        });
        if let Some(ref cwd) = a.detail {
            preview["description"] = json!(cwd);
        }
        obj["preview"] = preview;
    } else if let Some(ref text) = a.path_uri.as_ref().or(summary_text.as_ref()) {
        obj["preview"] = json!({
            "t": "text",
            "text": text,
        });
    }
    obj
}

fn build_approval_response(
    approval: &PendingApproval,
    confirm: bool,
    always: bool,
) -> ApprovalResponse {
    let scope = if approval.supports_scope {
        Some(
            if always {
                "PERMISSION_SCOPE_CONVERSATION"
            } else {
                "PERMISSION_SCOPE_ONCE"
            }
            .to_owned(),
        )
    } else {
        None
    };
    ApprovalResponse {
        trajectory_id: approval.trajectory_id.clone(),
        step_index: approval.step_index,
        variant: approval.variant.clone(),
        confirm,
        proposed_command_line: approval.command_line.clone(),
        submitted_command_line: approval.command_line.clone(),
        path_uri: approval.path_uri.clone(),
        scope,
        action: (approval.variant == "elicitation")
            .then(|| if confirm { "accept" } else { "decline" }.to_owned()),
        ..Default::default()
    }
}

fn decode_mobile_answer_to_approval(
    entry: &PendingInteractionEntry,
    answer: &Value,
) -> Result<ApprovalResponse> {
    let t = answer.get("t").and_then(Value::as_str).unwrap_or("");
    if t == "question" {
        let skipped = answer.get("skipped").and_then(Value::as_bool) == Some(true);
        let responses = if skipped {
            None
        } else {
            let picks = answer
                .get("picks")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let questions = entry.approval.questions.as_deref().unwrap_or(&[]);
            let list = if !questions.is_empty() {
                questions
                    .iter()
                    .enumerate()
                    .map(|(idx, q)| {
                        let chosen: Vec<&str> = picks
                            .get(idx)
                            .and_then(Value::as_array)
                            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                            .unwrap_or_default();
                        let mut selected_ids = Vec::new();
                        let mut write_in_parts = Vec::new();
                        for item in chosen {
                            let trimmed = item.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            if let Some(opt) = q
                                .options
                                .iter()
                                .find(|o| o.id == trimmed || o.text == trimmed)
                            {
                                if !selected_ids.contains(&opt.id) {
                                    selected_ids.push(opt.id.clone());
                                }
                            } else {
                                write_in_parts.push(trimmed);
                            }
                        }
                        let write_in = write_in_parts.join("；");
                        let q_skipped = selected_ids.is_empty() && write_in.is_empty();
                        json!({
                            "question": q.question,
                            "options": q.options,
                            "isMultiSelect": q.is_multi_select,
                            "selectedOptionIds": selected_ids,
                            "writeInResponse": write_in,
                            "skipped": q_skipped,
                        })
                    })
                    .collect()
            } else {
                picks
                    .into_iter()
                    .map(|p| {
                        let selected: Vec<String> = p
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect()
                            })
                            .unwrap_or_default();
                        json!({ "selectedOptionIds": selected })
                    })
                    .collect()
            };
            Some(list)
        };
        return Ok(ApprovalResponse {
            trajectory_id: entry.approval.trajectory_id.clone(),
            step_index: entry.approval.step_index,
            variant: entry.approval.variant.clone(),
            confirm: !skipped,
            responses,
            ..Default::default()
        });
    }

    let decision = answer
        .get("decision")
        .and_then(Value::as_str)
        .unwrap_or("deny");
    let (confirm, always) = match decision {
        "allowAlways" => (true, true),
        "allowOnce" => (true, false),
        _ => (false, false),
    };
    Ok(build_approval_response(&entry.approval, confirm, always))
}

fn extract_mobile_context(steps: &[Value]) -> Option<Value> {
    let mut telemetry = crate::chat_ops::StreamTelemetry::default();
    crate::chat_ops::merge_stream_telemetry_from_steps(
        &mut telemetry,
        steps,
        0,
        None,
        None,
        now_epoch_ms(),
    );
    let used = telemetry.context_tokens?;
    let window = telemetry.context_limit.unwrap_or(200_000);
    let parts: Vec<Value> = telemetry
        .token_groups
        .iter()
        .map(|g| json!({ "part": g.label, "tokens": g.tokens }))
        .collect();
    Some(json!({
        "window": window,
        "used": used,
        "parts": parts,
    }))
}

/// Encodes AntiCode's [`UserQuotaSummary`] into BaoCode Mobile's `LinkSessionUpdate.quota` shape,
/// matching the active model's quota pool first (Gemini vs Claude/GPT vs Helium).
pub fn encode_mobile_quota(
    summary: &UserQuotaSummary,
    selected_model_id: Option<&str>,
    selected_model_label: Option<&str>,
    fetched_at_ms: u64,
) -> Value {
    let pool = select_matching_quota_pool(summary, selected_model_id, selected_model_label);
    let mut windows = Vec::new();
    if let Some(p) = pool {
        if let Some(ref b5) = p.window_5h {
            windows.push(encode_quota_window(b5, Some(300)));
        }
        if let Some(ref bw) = p.window_weekly {
            windows.push(encode_quota_window(bw, Some(7 * 24 * 60)));
        }
    } else if let Some(m) = selected_model_id
        .and_then(|id| summary.models.iter().find(|item| item.id == id))
        .or_else(|| summary.models.first())
        && let Some(frac) = m.remaining_fraction
    {
        let mut w = json!({
            "minutes": 300,
            "left": (frac.clamp(0.0, 1.0) * 100.0).round() as i64,
        });
        if let Some(ms) = m.reset_time.as_deref().and_then(parse_timestamp_ms) {
            w["resets"] = json!(ms);
        }
        windows.push(w);
    }

    let account_name = summary
        .email
        .as_deref()
        .or(summary.account_name.as_deref())
        .unwrap_or("Antigravity");
    let plan = summary
        .plan_name
        .as_deref()
        .or(summary.tier_name.as_deref());

    let mut account = json!({
        "name": account_name,
        "current": true,
        "at": fetched_at_ms,
        "windows": windows,
    });
    if let Some(p) = plan.filter(|s| !s.is_empty()) {
        account["plan"] = json!(p);
    }
    json!({
        "provider": "Antigravity",
        "accounts": [account],
    })
}

fn select_matching_quota_pool<'a>(
    summary: &'a UserQuotaSummary,
    selected_model_id: Option<&str>,
    selected_model_label: Option<&str>,
) -> Option<&'a chat::QuotaPoolItem> {
    if summary.quota_pools.is_empty() {
        return None;
    }
    let needle = format!(
        "{} {}",
        selected_model_id.unwrap_or(""),
        selected_model_label.unwrap_or("")
    )
    .to_ascii_lowercase();

    if !needle.trim().is_empty() {
        // 1. Direct label match in pool's model_labels
        if let Some(label) = selected_model_label {
            let low = label.to_ascii_lowercase();
            if let Some(found) = summary.quota_pools.iter().find(|p| {
                p.model_labels
                    .iter()
                    .any(|ml| ml.to_ascii_lowercase().contains(&low) || low.contains(&ml.to_ascii_lowercase()))
            }) {
                return Some(found);
            }
        }
        // 2. Family match (Claude/GPT vs Gemini/Helium)
        let is_claude_gpt =
            needle.contains("claude") || needle.contains("gpt") || needle.contains("o3") || needle.contains("o4");
        let is_gemini = needle.contains("gemini") || needle.contains("helium");
        if is_claude_gpt
            && let Some(found) = summary.quota_pools.iter().find(|p| {
                let k = format!("{} {}", p.key, p.display_name).to_ascii_lowercase();
                k.contains("claude") || k.contains("gpt")
            })
        {
            return Some(found);
        }
        if is_gemini
            && let Some(found) = summary.quota_pools.iter().find(|p| {
                let k = format!("{} {}", p.key, p.display_name).to_ascii_lowercase();
                k.contains("gemini") || k.contains("helium")
            })
        {
            return Some(found);
        }
    }
    summary.quota_pools.first()
}

fn encode_quota_window(bucket: &chat::QuotaBucketItem, minutes: Option<u64>) -> Value {
    let left = bucket
        .remaining_fraction
        .map(|f| (f.clamp(0.0, 1.0) * 100.0).round() as i64)
        .unwrap_or(100);
    let mut obj = json!({ "left": left });
    if let Some(m) = minutes {
        obj["minutes"] = json!(m);
    }
    if let Some(ms) = bucket.reset_time.as_deref().and_then(parse_timestamp_ms) {
        obj["resets"] = json!(ms);
    }
    obj
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_steps_interactions_and_matching_quota_pool() {
        let steps = vec![
            json!({
                "userInput": { "items": [{ "text": "帮我跑一下测试" }] }
            }),
            json!({
                "plannerResponse": {
                    "thinking": "先运行 cargo test",
                    "response": "好的，马上运行测试。"
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "runCommand": {
                    "commandLine": "cargo test",
                    "cwd": "/repo",
                    "combinedOutput": { "full": "test result: ok." }
                }
            }),
        ];
        let items = steps_to_mobile_items(&steps);
        assert_eq!(items.len(), 4);
        assert_eq!(items[0]["t"], "user");
        assert_eq!(items[1]["t"], "thinking");
        assert_eq!(items[2]["t"], "text");
        assert_eq!(items[3]["t"], "tool");
        assert_eq!(items[3]["kind"], "command");
        assert_eq!(items[3]["status"], "succeeded");

        let quota = UserQuotaSummary {
            account_name: Some("Tester".into()),
            email: Some("tester@example.com".into()),
            avatar_url: None,
            plan_name: Some("Pro".into()),
            tier_name: None,
            tier_id: None,
            tier_description: None,
            prompt_credits_remaining: None,
            prompt_credits_monthly: None,
            flow_credits_remaining: None,
            flow_credits_monthly: None,
            models: vec![],
            quota_pools: vec![
                chat::QuotaPoolItem {
                    key: "gemini".into(),
                    label: "Gemini".into(),
                    display_name: "Gemini 3".into(),
                    window_5h: Some(chat::QuotaBucketItem {
                        bucket_id: "g5".into(),
                        window: "5h".into(),
                        remaining_fraction: Some(0.82),
                        reset_time: Some("2026-12-20T12:00:00Z".into()),
                        is_reset: false,
                    }),
                    window_weekly: None,
                    model_labels: vec!["Gemini 3 Pro".into()],
                },
                chat::QuotaPoolItem {
                    key: "claude".into(),
                    label: "Claude".into(),
                    display_name: "Claude / GPT".into(),
                    window_5h: Some(chat::QuotaBucketItem {
                        bucket_id: "c5".into(),
                        window: "5h".into(),
                        remaining_fraction: Some(0.35),
                        reset_time: None,
                        is_reset: false,
                    }),
                    window_weekly: Some(chat::QuotaBucketItem {
                        bucket_id: "cw".into(),
                        window: "weekly".into(),
                        remaining_fraction: Some(0.60),
                        reset_time: None,
                        is_reset: false,
                    }),
                    model_labels: vec!["Claude Sonnet 4.5".into()],
                },
            ],
            raw_quota_summary: None,
        };

        let claude_q = encode_mobile_quota(
            &quota,
            Some("MODEL_CLAUDE_4_5_SONNET"),
            Some("Claude Sonnet 4.5"),
            1_700_000_000_000,
        );
        assert_eq!(claude_q["provider"], "Antigravity");
        assert_eq!(claude_q["accounts"][0]["windows"][0]["left"], 35);
        assert_eq!(claude_q["accounts"][0]["windows"][1]["left"], 60);

        let gemini_q = encode_mobile_quota(
            &quota,
            Some("MODEL_GEMINI_HELIUM"),
            Some("Gemini Helium"),
            1_700_000_000_000,
        );
        assert_eq!(gemini_q["accounts"][0]["windows"][0]["left"], 82);
    }

    #[test]
    fn encodes_and_decodes_approval_and_question_interactions() {
        let approval = PendingApproval {
            trajectory_id: "traj-1".into(),
            step_index: 4,
            variant: "runCommand".into(),
            title: "approval.runCommand".into(),
            detail: Some("/repo".into()),
            command_line: Some("rm -rf build".into()),
            path_uri: None,
            supports_scope: false,
            questions: None,
            permission_action: None,
            shell_name: None,
            mcp_server: None,
            mcp_tool: None,
            target_url: None,
        };
        let entry = PendingInteractionEntry {
            request_id: "traj-1:4:runCommand".into(),
            approval,
        };
        let encoded = encode_pending_interaction(&entry);
        assert_eq!(encoded["t"], "approval");
        assert_eq!(encoded["preview"]["t"], "command");
        assert_eq!(encoded["preview"]["command"], "rm -rf build");

        let allow = decode_mobile_answer_to_approval(
            &entry,
            &json!({"t": "approval", "decision": "allowOnce"}),
        )
        .unwrap();
        assert!(allow.confirm);
        assert_eq!(allow.step_index, 4);
        assert_eq!(allow.proposed_command_line.as_deref(), Some("rm -rf build"));

        let deny = decode_mobile_answer_to_approval(
            &entry,
            &json!({"t": "approval", "decision": "deny"}),
        )
        .unwrap();
        assert!(!deny.confirm);

        let q_approval = PendingApproval {
            trajectory_id: "traj-2".into(),
            step_index: 5,
            variant: "askQuestion".into(),
            title: "approval.askQuestion".into(),
            detail: Some("请确认版本".into()),
            command_line: None,
            path_uri: None,
            supports_scope: false,
            questions: Some(vec![crate::chat::AskQuestionEntry {
                question: "新版本号定为多少？".into(),
                options: vec![
                    crate::chat::AskQuestionOption {
                        id: "opt_0".into(),
                        text: "0.3.13".into(),
                    },
                    crate::chat::AskQuestionOption {
                        id: "opt_1".into(),
                        text: "0.4.0".into(),
                    },
                ],
                is_multi_select: false,
            }]),
            permission_action: None,
            shell_name: None,
            mcp_server: None,
            mcp_tool: None,
            target_url: None,
        };
        let q_entry = PendingInteractionEntry {
            request_id: "traj-2:5:askQuestion".into(),
            approval: q_approval,
        };
        let q_encoded = encode_pending_interaction(&q_entry);
        assert_eq!(q_encoded["t"], "question");
        assert_eq!(q_encoded["questions"][0]["options"][1]["label"], "0.4.0");

        let q_decoded = decode_mobile_answer_to_approval(
            &q_entry,
            &json!({"t": "question", "picks": [["0.4.0"]]}),
        )
        .unwrap();
        assert!(q_decoded.confirm);
        let responses = q_decoded.responses.unwrap();
        assert_eq!(responses[0]["selectedOptionIds"], json!(["opt_1"]));
        assert_eq!(responses[0]["writeInResponse"], "");
        assert_eq!(responses[0]["skipped"], false);
    }

    #[test]
    fn strips_next_button_tags_for_mobile_messages() {
        let complete = "查到了结果。\n\n[next-button:重跑构建] [next-button:晚点再说]\n";
        assert_eq!(strip_next_button_tags(complete, false), "查到了结果。");

        let partial = "正在收尾中。\n\n[next-button:重跑构建] [next-button:还没写完";
        assert_eq!(strip_next_button_tags(partial, true), "正在收尾中。");

        let fenced = "示例：\n```text\n[next-button:保留在代码块里]";
        assert_eq!(strip_next_button_tags(fenced, true), fenced);

        let plain = "普通正文没有任何标签";
        assert_eq!(strip_next_button_tags(plain, false), plain);
    }

    #[test]
    fn maps_background_summary_status_to_running_and_preserves_slash_swarm() {
        assert_eq!(map_summary_status("background"), "running");
        assert_eq!(map_summary_status("running"), "running");
        assert_eq!(map_summary_status("waiting"), "needsInput");
        assert_eq!(map_summary_status("standby"), "idle");
        assert_eq!(map_summary_status("idle"), "idle");

        // Structured slashCommand in userInput restores leading `/swarm` prefix
        let steps = vec![json!({
            "userInput": {
                "items": [
                    { "item": { "slashCommand": { "info": { "name": "swarm" } } } },
                    { "text": "帮我并行实现手机版 Swarm 桥接" }
                ]
            }
        })];
        let items = steps_to_mobile_items(&steps);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["t"], "user");
        assert_eq!(items[0]["text"], "/swarm 帮我并行实现手机版 Swarm 桥接");
    }

    #[test]
    fn projects_swarm_agents_helpers_board_cards_and_friendly_tools() {
        use crate::swarm::{MobileSwarmMember, MobileSwarmMessage, MobileSwarmStatus};

        let worker_steps = vec![
            json!({
                "userInput": { "items": [{ "text": "<SYSTEM_MESSAGE>internal wakeup</SYSTEM_MESSAGE>" }] }
            }),
            json!({
                "plannerResponse": {
                    "thinking": "Check mobile protocol fields",
                    "toolCalls": [
                        {
                            "id": "call-nested-swarm",
                            "name": "default_api:swarm",
                            "argumentsJson": json!({
                                "action": "add",
                                "name": "helper-a",
                                "brief": "Double check codec"
                            }).to_string()
                        }
                    ]
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "generic": {
                    "result": json!({
                        "status": "added",
                        "name": "helper-a",
                        "conversation_id": "22222222-3333-4444-5555-666666666666",
                        "open_board": "[Open](sidecar://swarm/swarm_board/?auto_open=false)"
                    }).to_string()
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "runCommand": {
                    "commandLine": "cargo test",
                    "combinedOutput": { "full": "ok" }
                }
            }),
        ];

        let worker_member = MobileSwarmMember {
            id: "11111111-2222-3333-4444-555555555555".into(),
            name: "impl-1".into(),
            is_coordinator: false,
            status: MobileSwarmStatus::Idle,
            model: Some("Gemini 3.1 Pro".into()),
            brief: Some("Implement bridge".into()),
            step_count: Some(4),
            started_at: Some("2026-12-25T01:00:00Z".into()),
            updated_at: Some("2026-12-25T01:02:00Z".into()),
            last_post_seq: Some(4),
            last_post_preview: Some("@coordinator [done] Finished bridge".into()),
        };

        let all_msgs = vec![
            MobileSwarmMessage {
                seq: 1,
                agent: "coordinator".into(),
                text: "@impl-1 Implement bridge".into(),
                time: Some("2026-12-25T01:00:00Z".into()),
                is_brief: true,
                mentions: vec!["impl-1".into()],
                is_all: false,
            },
            MobileSwarmMessage {
                seq: 2,
                agent: "impl-1".into(),
                text: "Progress update: remote.rs done.".into(),
                time: Some("2026-12-25T01:00:40Z".into()),
                is_brief: false,
                mentions: vec![],
                is_all: false,
            },
            MobileSwarmMessage {
                seq: 3,
                agent: "helper-a".into(),
                text: "@impl-1 Verified chat_codec keys.".into(),
                time: Some("2026-12-25T01:01:10Z".into()),
                is_brief: false,
                mentions: vec!["impl-1".into()],
                is_all: false,
            },
            MobileSwarmMessage {
                seq: 4,
                agent: "impl-1".into(),
                text: "@coordinator [done] Finished bridge".into(),
                time: Some("2026-12-25T01:02:00Z".into()),
                is_brief: false,
                mentions: vec!["coordinator".into()],
                is_all: false,
            },
        ];
        let own_posts: Vec<&MobileSwarmMessage> =
            all_msgs.iter().filter(|m| m.agent == "impl-1").collect();

        let (children, tool_uses, _activity, failure) = build_worker_children_and_stats(
            &worker_member,
            &worker_steps,
            &all_msgs,
            &own_posts,
            "/repo",
            0,
            &HashMap::from([
                ("impl-1".into(), "impl-1".into()),
                ("helper-a".into(), "helper-a".into()),
            ]),
        );
        assert!(failure.is_none());
        assert_eq!(tool_uses, 2);
        // Children should have: incoming board message from @helper-a, thinking, nested Swarm tool (not recursive agent!), runCommand tool, and earlier post #2
        assert_eq!(children[0]["t"], "user");
        assert_eq!(children[0]["agent"], "@helper-a");
        assert!(children[0].get("agentSession").is_none());
        assert!(children.iter().all(|c| c["t"] != "agent"), "worker children must not recursively expand AgentItem");
        assert!(children.iter().any(|c| c["t"] == "tool" && c["tool"] == "Swarm"));
        assert!(children.iter().any(|c| c["t"] == "text" && c["text"] == "Progress update: remote.rs done."));
        assert!(children.iter().all(|c| c["text"] != "<SYSTEM_MESSAGE>internal wakeup</SYSTEM_MESSAGE>"));

        let projection = SwarmProjection {
            workers: vec![
                ProjectedSwarmWorker {
                    id: "swarm-worker:impl-1".into(),
                    name: "impl-1".into(),
                    status: "succeeded",
                    is_running: false,
                    model: Some("Gemini 3.1 Pro".into()),
                    prompt: Some("Implement bridge".into()),
                    tool_uses: Some(tool_uses),
                    activity: None,
                    started_at_ms: parse_timestamp_ms("2026-12-25T01:00:00Z"),
                    duration_ms: Some(120_000),
                    result: Some("@coordinator [done] Finished bridge".into()),
                    summary: None,
                    children,
                },
                ProjectedSwarmWorker {
                    id: "swarm-worker:helper-a".into(),
                    name: "helper-a".into(),
                    status: "running",
                    is_running: true,
                    model: Some("Claude Sonnet 4.6".into()),
                    prompt: Some("Double check codec".into()),
                    tool_uses: Some(1),
                    activity: Some("Reading chat_codec.dart".into()),
                    started_at_ms: parse_timestamp_ms("2026-12-25T01:00:30Z"),
                    duration_ms: None,
                    result: None,
                    summary: Some("Reading chat_codec.dart".into()),
                    children: vec![],
                },
            ],
            board_messages: all_msgs,
            board_tz_offset_secs: 0,
        };

        // Coordinator steps include plannerResponse-only toolCalls + generic.result-only steps
        let coord_steps = vec![
            json!({
                "plannerResponse": {
                    "toolCalls": [
                        {
                            "name": "default_api:swarm",
                            "argumentsJson": json!({"action": "title", "title": "Mobile Swarm"}).to_string()
                        },
                        {
                            "name": "default_api:swarm",
                            "argumentsJson": json!({"action": "add", "name": "impl-1", "brief": "Implement bridge"}).to_string()
                        }
                    ]
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "generic": { "result": json!({"status": "titled", "title": "Mobile Swarm"}).to_string() }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "generic": {
                    "result": json!({
                        "status": "added",
                        "name": "impl-1",
                        "conversation_id": "11111111-2222-3333-4444-555555555555",
                        "open_board": "[Open](sidecar://swarm/swarm_board/?auto_open=false)"
                    }).to_string()
                }
            }),
            json!({
                "plannerResponse": {
                    "toolCalls": [
                        {
                            "name": "read_board",
                            "argumentsJson": json!({"since": 1}).to_string()
                        },
                        {
                            "name": "post_message",
                            "argumentsJson": json!({"text": "@impl-1 Thanks!"}).to_string()
                        }
                    ]
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "generic": {
                    "result": json!({
                        "head": 2,
                        "messages": [{"seq": 2, "agent": "impl-1", "text": "Progress update: remote.rs done."}]
                    }).to_string()
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "generic": { "result": json!({"status": "posted", "seq": 5}).to_string() }
            }),
        ];

        let items = steps_to_mobile_items_with_swarm(&coord_steps, "/repo", false, Some(&projection));

        // 0: swarm(title) -> ToolCallItem kind=agent tool=Swarm
        assert_eq!(items[0]["t"], "tool");
        assert_eq!(items[0]["kind"], "agent");
        assert_eq!(items[0]["tool"], "Swarm");
        assert_eq!(items[0]["label"], "已命名蜂群");
        assert_eq!(items[0]["target"], "Mobile Swarm");

        // 1: swarm(add impl-1) -> in-place AgentItem (not a plain tool row!)
        assert_eq!(items[1]["t"], "agent");
        assert_eq!(items[1]["id"], "swarm-worker:impl-1");
        assert_eq!(items[1]["description"], "@impl-1");
        assert_eq!(items[1]["agentType"], "Swarm");
        assert_eq!(items[1]["background"], true);
        assert_eq!(items[1]["status"], "succeeded");
        assert_eq!(items[1]["result"], "@coordinator [done] Finished bridge");
        assert!(items[1]["children"].as_array().unwrap().len() >= 4);

        // 2: board message #2 flushed BEFORE read_board(head: 2)
        assert_eq!(items[2]["t"], "user");
        assert_eq!(items[2]["agent"], "@impl-1");
        assert_eq!(items[2]["text"], "Progress update: remote.rs done.");
        assert!(items[2].get("agentSession").is_none());

        // 3: read_board -> ToolCallItem kind=message tool=SwarmBoard
        assert_eq!(items[3]["t"], "tool");
        assert_eq!(items[3]["kind"], "message");
        assert_eq!(items[3]["tool"], "SwarmBoard");
        assert_eq!(items[3]["label"], "已查看蜂群留言板");
        assert_eq!(items[3]["target"], "#1+");
        let board_out = items[3]["output"].as_str().unwrap();
        assert!(board_out.contains("#2 @impl-1"));
        assert!(board_out.contains("Progress update: remote.rs done."));
        assert!(!board_out.contains("\"messages\""));

        // 4: post_message -> ToolCallItem kind=message tool=SendMessage with label & body in output
        assert_eq!(items[4]["t"], "tool");
        assert_eq!(items[4]["kind"], "message");
        assert_eq!(items[4]["tool"], "SendMessage");
        assert_eq!(items[4]["label"], "已发送蜂群消息");
        assert_eq!(items[4]["output"], "@impl-1 Thanks!");

        // 5: helper worker not in coordinator steps is projected as AgentItem
        assert_eq!(items[5]["t"], "agent");
        assert_eq!(items[5]["id"], "swarm-worker:helper-a");
        assert_eq!(items[5]["status"], "running");
        assert_eq!(items[5]["activity"], "Reading chat_codec.dart");

        // 6 & 7: latest unread disk board posts (#3 and #4) appended as AgentMessageCard
        assert_eq!(items[6]["t"], "user");
        assert_eq!(items[6]["agent"], "@helper-a");
        assert_eq!(items[7]["t"], "user");
        assert_eq!(items[7]["agent"], "@impl-1");
        assert_eq!(items[7]["text"], "@coordinator [done] Finished bridge");

        // Tasks[] contains only running workers
        let tasks = encode_swarm_tasks(&projection);
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["id"], "swarm-worker:helper-a");
        assert_eq!(tasks[0]["toolUseId"], "swarm-worker:helper-a");
        assert_eq!(tasks[0]["kind"], "agent");
        assert_eq!(tasks[0]["description"], "@helper-a");
        assert_eq!(tasks[0]["status"], "running");
        assert_eq!(tasks[0]["stoppable"], true);

        // Verify common_prefix incremental sync compatibility when an AgentItem's children grow
        let mut next_projection = projection.clone();
        next_projection.workers[1].children.push(json!({"t": "thinking", "text": "Inspecting"}));
        let next_items =
            steps_to_mobile_items_with_swarm(&coord_steps, "/repo", false, Some(&next_projection));
        let common_prefix = items
            .iter()
            .zip(next_items.iter())
            .take_while(|(a, b)| a == b)
            .count();
        assert_eq!(common_prefix, 5, "prefix should match up to unchanged items before helper-a");
        let mut mirrored = items[..common_prefix].to_vec();
        mirrored.extend_from_slice(&next_items[common_prefix..]);
        assert_eq!(mirrored.len(), next_items.len());
        assert_eq!(mirrored, next_items);
    }

    #[test]
    fn failed_swarm_add_does_not_block_retry_and_sharded_add_avoids_phantom_card() {
        // 1. Failed add (step 1) renders as failed Swarm tool row without claiming `emitted_workers`,
        //    so retried successful add (step 2) renders the real AgentItem card.
        let steps = vec![
            json!({
                "plannerResponse": {
                    "toolCalls": [{
                        "name": "swarm",
                        "argumentsJson": json!({"action": "add", "name": "auditor", "model": "bad"}).to_string()
                    }]
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_ERROR",
                "generic": { "result": json!({"status": "error", "message": "unknown model"}).to_string() }
            }),
            json!({
                "plannerResponse": {
                    "toolCalls": [{
                        "name": "swarm",
                        "argumentsJson": json!({"action": "add", "name": "auditor", "brief": "Audit code"}).to_string()
                    }]
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "generic": {
                    "result": json!({
                        "status": "added",
                        "name": "auditor",
                        "conversation_id": "11111111-2222-3333-4444-555555555555",
                        "open_board": "[Open](sidecar://swarm/swarm_board/?auto_open=false)"
                    }).to_string()
                }
            }),
        ];
        let items = steps_to_mobile_items(&steps);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["t"], "tool");
        assert_eq!(items[0]["tool"], "Swarm");
        assert_eq!(items[0]["status"], "failed");
        assert!(items[0]["output"].as_str().unwrap().contains("unknown model"));
        assert_eq!(items[1]["t"], "agent");
        assert_eq!(items[1]["id"], "swarm-worker:auditor");
        assert_eq!(items[1]["status"], "succeeded");

        // 2. Sharded batch response containing base `name: "impl"` + `workers: [impl-1, impl-2]`
        //    must not emit a phantom `@impl` card.
        let sharded_res = json!({
            "status": "added",
            "name": "impl",
            "workers": [
                {"name": "impl-1", "conversation_id": "11111111-2222-3333-4444-555555555555"},
                {"name": "impl-2", "conversation_id": "22222222-3333-4444-5555-666666666666"}
            ],
            "open_board": "[Open](sidecar://swarm/swarm_board/?auto_open=false)"
        });
        let extracted = extract_swarm_add_workers(None, Some(&sharded_res));
        let names: Vec<&str> = extracted.iter().map(|(n, _, _)| n.as_str()).collect();
        assert_eq!(names, vec!["impl-1", "impl-2"]);
    }

    #[test]
    fn parallel_typed_and_running_swarm_tool_calls_do_not_misalign() {
        let steps = vec![
            json!({
                "plannerResponse": {
                    "toolCalls": [
                        {
                            "name": "read_file",
                            "argumentsJson": json!({"Path": "/repo/Cargo.toml"}).to_string()
                        },
                        {
                            "name": "swarm_wait",
                            "argumentsJson": json!({"since": 4}).to_string()
                        }
                    ]
                }
            }),
            json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "viewFile": { "absolutePathUri": "file:///repo/Cargo.toml" }
            }),
            // Running generic swarm_wait step with no metadata.toolCall.name and no result yet
            json!({
                "type": "CORTEX_STEP_TYPE_GENERIC",
                "status": "CORTEX_STEP_STATUS_RUNNING",
                "generic": {}
            }),
        ];
        let items = steps_to_mobile_items_with_live(&steps, "/repo", true);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["t"], "tool");
        assert_eq!(items[0]["kind"], "read");
        assert_eq!(items[1]["t"], "tool");
        assert_eq!(items[1]["tool"], "SwarmBoard");
        assert_eq!(items[1]["label"], "正在等待蜂群留言板");
        assert_eq!(items[1]["target"], "#4+");
        assert_eq!(items[1]["status"], "running");
    }

    #[test]
    fn calibrates_naive_board_timestamps_against_utc_worker_times_and_normalizes_agent_casing() {
        use crate::swarm::{MobileSwarmMember, MobileSwarmMessage, MobileSwarmStatus};

        // Simulate UTC+8 board.jsonl local timestamps paired with UTC LS createdTime
        let members = vec![MobileSwarmMember {
            id: "11111111-2222-3333-4444-555555555555".into(),
            name: "WorkerOne".into(),
            is_coordinator: false,
            status: MobileSwarmStatus::Idle,
            model: None,
            brief: Some("check tz".into()),
            step_count: Some(2),
            started_at: Some("2026-12-25T10:00:01Z".into()),
            updated_at: None,
            last_post_seq: Some(2),
            last_post_preview: None,
        }];
        let messages = vec![
            MobileSwarmMessage {
                seq: 1,
                agent: "coordinator".into(),
                text: "@WorkerOne check tz".into(),
                // Naive local time in UTC+8 (18:00:00 == 10:00:00Z)
                time: Some("2026-12-25 18:00:00".into()),
                is_brief: true,
                mentions: vec!["WorkerOne".into()],
                is_all: false,
            },
            MobileSwarmMessage {
                seq: 2,
                agent: "workerone".into(), // lowercase casing mismatch in board.jsonl
                text: "@coordinator done".into(),
                time: Some("2026-12-25 18:02:00".into()),
                is_brief: false,
                mentions: vec!["coordinator".into()],
                is_all: false,
            },
        ];

        let offset = estimate_board_tz_offset_secs(&members, &messages);
        assert_eq!(offset, 8 * 3_600);

        let expected_utc_ms = parse_timestamp_ms("2026-12-25T10:02:00Z").unwrap();
        let actual_ms = parse_timestamp_ms_with_naive_offset("2026-12-25 18:02:00", offset).unwrap();
        assert_eq!(actual_ms, expected_utc_ms);

        // Explicit UTC timestamps are unaffected by naive offset
        assert_eq!(
            parse_timestamp_ms_with_naive_offset("2026-12-25T10:02:00Z", offset),
            Some(expected_utc_ms)
        );

        // AgentMessageCard normalizes sender casing to roster canonical `@WorkerOne`
        let proj = SwarmProjection {
            workers: vec![ProjectedSwarmWorker {
                id: "swarm-worker:WorkerOne".into(),
                name: "WorkerOne".into(),
                status: "succeeded",
                is_running: false,
                model: None,
                prompt: None,
                tool_uses: None,
                activity: None,
                started_at_ms: parse_timestamp_ms("2026-12-25T10:00:01Z"),
                duration_ms: Some(119_000),
                result: Some("@coordinator done".into()),
                summary: None,
                children: vec![],
            }],
            board_messages: messages,
            board_tz_offset_secs: offset,
        };
        let items = steps_to_mobile_items_with_swarm(&[], "/repo", false, Some(&proj));
        let card = items
            .iter()
            .find(|i| i["t"] == "user" && i.get("agent").is_some())
            .unwrap();
        assert_eq!(card["agent"], "@WorkerOne");
        assert_eq!(card["at"], expected_utc_ms);
    }

    #[test]
    fn encodes_mobile_extensions_for_skills_mcps_and_plugins() {
        let records = vec![
            MobileExtensionRecord {
                kind: "skill".into(),
                scope: "user".into(),
                name: "find-skills".into(),
                description: "Discover skills".into(),
                project: None,
                enabled: Some(true),
            },
            MobileExtensionRecord {
                kind: "skill".into(),
                scope: "project".into(),
                name: "ui-standards".into(),
                description: "AntiCode UI rules".into(),
                project: Some("/repo/app".into()),
                enabled: Some(true),
            },
            MobileExtensionRecord {
                kind: "mcp".into(),
                scope: "user".into(),
                name: "github".into(),
                description: "npx github-mcp".into(),
                project: None,
                enabled: Some(false),
            },
        ];
        let encoded = encode_mobile_extensions(&records);
        let items = encoded["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["kind"], "skill");
        assert_eq!(items[0]["scope"], "user");
        assert!(items[0].get("project").is_none());
        assert_eq!(items[1]["scope"], "project");
        assert_eq!(items[1]["project"], "/repo/app");
        assert_eq!(items[2]["kind"], "mcp");
        assert_eq!(items[2]["enabled"], false);
    }

    #[test]
    fn groups_model_families_deduplicates_effort_and_maps_variants() {
        let catalog = vec![
            Model {
                id: "MODEL_NEON_LOW".into(),
                label: "Gemini Neon (Low)".into(),
            },
            Model {
                id: "MODEL_NEON_MED".into(),
                label: "Gemini Neon (Medium)".into(),
            },
            Model {
                id: "MODEL_NEON_HIGH".into(),
                label: "Gemini Neon (High)".into(),
            },
            Model {
                id: "MODEL_NEON_XHIGH".into(),
                label: "Gemini Neon (XHigh)".into(),
            },
            Model {
                id: "MODEL_CLAUDE".into(),
                label: "Claude Sonnet 4.6".into(),
            },
        ];

        let defaults = HostDefaults {
            default_model: "MODEL_NEON_XHIGH".into(),
            default_effort: "medium".into(),
            approval_policy: "default".into(),
        };
        let (choices, actual) = build_mobile_choices_from_catalog(&catalog, None, Some(&defaults));
        assert_eq!(actual.as_deref(), Some("MODEL_NEON_XHIGH"));

        let model_choice = choices.iter().find(|c| c["kind"] == "model").unwrap();
        let opts = model_choice["options"].as_array().unwrap();
        assert_eq!(opts.len(), 2, "Neon variants should collapse into a single family");
        assert_eq!(opts[0]["label"], "Gemini Neon");
        assert_eq!(opts[1]["label"], "Claude Sonnet 4.6");
        assert_eq!(model_choice["selected"], "MODEL_NEON_HIGH");

        let effort_choice = choices.iter().find(|c| c["kind"] == "effort").unwrap();
        assert_eq!(effort_choice["selected"], "xhigh");
        assert_eq!(effort_choice["options"].as_array().unwrap().len(), 4);

        // User chooses effort = low -> resolves to MODEL_NEON_LOW
        let pref = SessionPreferences {
            model: Some("MODEL_NEON_HIGH".into()),
            effort: Some("low".into()),
            permission: None,
            browser_session_auto_allow: false,
        };
        let resolved = resolve_mobile_model_and_effort(
            &catalog,
            pref.model.as_deref(),
            pref.effort.as_deref(),
            Some(&defaults.default_model),
            Some(&defaults.default_effort),
        )
        .unwrap();
        assert_eq!(resolved.family_id, "MODEL_NEON_HIGH");
        assert_eq!(resolved.actual_model_id, "MODEL_NEON_LOW");
        assert_eq!(resolved.selected_effort, "low");

        // Friendly model display name resolves raw LS slugs against catalog and via fallback
        assert_eq!(
            friendly_model_display_name("gemini-4-neon-xhigh", &catalog),
            "Gemini Neon (XHigh)"
        );
        assert_eq!(
            friendly_model_display_name("gemini-4-neon-xhigh", &[]),
            "Gemini 4 Neon (XHigh)"
        );
        assert_eq!(
            friendly_model_display_name("claude-opus-4-6", &[]),
            "Claude Opus 4.6"
        );
    }

    #[test]
    fn formats_swarm_board_output_and_strips_sidecar_links() {
        let raw_board = json!({
            "head": 29,
            "messages": [
                {
                    "seq": 28,
                    "agent": "verifier",
                    "time": "2026-12-25 19:15:22",
                    "text": "首轮审查发现 1 个 P1 问题\n请先修复"
                },
                {
                    "seq": 29,
                    "agent": "coordinator",
                    "time": "2026-12-25T19:18:00Z",
                    "text": "收到，立即修复"
                }
            ]
        })
        .to_string();
        let pretty = format_swarm_board_output(&raw_board);
        assert!(pretty.contains("#28 @verifier (19:15)\n首轮审查发现 1 个 P1 问题\n请先修复"));
        assert!(pretty.contains("#29 @coordinator (19:18)\n收到，立即修复"));
        assert!(!pretty.contains("{\"head\""));

        let empty_board = json!({"head": 33, "messages": []}).to_string();
        assert_eq!(format_swarm_board_output(&empty_board), "暂无新消息（最新 #33）");

        let reply = "已完成全部验证，可参考 [文档](https://example.com)。\n\n[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)\n\n[next-button:继续下一项]";
        let cleaned = sanitize_mobile_assistant_text(reply, false);
        assert_eq!(cleaned, "已完成全部验证，可参考 [文档](https://example.com)。");

        // Sidecar link inside fenced code block must remain intact
        let code_reply = "示例：\n```md\n[Open](sidecar://swarm/swarm_board/)\n```\n[Open the Swarm UI](sidecar://swarm/swarm_board/)";
        let cleaned_code = sanitize_mobile_assistant_text(code_reply, false);
        assert!(cleaned_code.contains("[Open](sidecar://swarm/swarm_board/)"));
        assert!(!cleaned_code.contains("Open the Swarm UI"));
    }

    #[test]
    fn preserves_worker_tool_steps_between_rounds_and_interleaves_earlier_posts() {
        use crate::swarm::{MobileSwarmMember, MobileSwarmMessage, MobileSwarmStatus};

        let member = MobileSwarmMember {
            id: "worker-1".into(),
            name: "verifier".into(),
            is_coordinator: false,
            status: MobileSwarmStatus::Killed,
            model: Some("gemini-4-neon-xhigh".into()),
            brief: Some("审核两轮改动".into()),
            step_count: Some(80),
            started_at: None,
            updated_at: None,
            last_post_seq: Some(32),
            last_post_preview: None,
        };
        let post1 = MobileSwarmMessage {
            seq: 23,
            agent: "verifier".into(),
            text: "@coordinator 第一轮审查报告：发现 1 个 P1".into(),
            time: None,
            is_brief: false,
            mentions: vec!["coordinator".into()],
            is_all: false,
        };
        let post2 = MobileSwarmMessage {
            seq: 32,
            agent: "verifier".into(),
            text: "@coordinator [done] 第二轮复验通过".into(),
            time: None,
            is_brief: false,
            mentions: vec!["coordinator".into()],
            is_all: false,
        };

        // Round 1: 45 read_file steps -> post1 -> Round 2: 50 runCommand steps -> post2
        let mut raw_steps = Vec::new();
        for i in 0..45 {
            raw_steps.push(json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "viewFile": { "absolutePathUri": format!("file:///repo/r1_{i}.rs") }
            }));
        }
        raw_steps.push(json!({
            "plannerResponse": {
                "toolCalls": [{
                    "name": "post_message",
                    "argumentsJson": json!({"text": post1.text}).to_string()
                }]
            }
        }));
        raw_steps.push(json!({
            "status": "CORTEX_STEP_STATUS_DONE",
            "generic": { "result": json!({"status": "posted", "seq": 23}).to_string() }
        }));
        for i in 0..50 {
            raw_steps.push(json!({
                "status": "CORTEX_STEP_STATUS_DONE",
                "runCommand": { "commandLine": format!("cargo test r2_{i}") }
            }));
        }
        raw_steps.push(json!({
            "plannerResponse": {
                "toolCalls": [{
                    "name": "post_message",
                    "argumentsJson": json!({"text": post2.text}).to_string()
                }]
            }
        }));
        raw_steps.push(json!({
            "status": "CORTEX_STEP_STATUS_DONE",
            "generic": { "result": json!({"status": "posted", "seq": 32}).to_string() }
        }));

        let all_msgs = vec![post1.clone(), post2.clone()];
        let own_posts = vec![&all_msgs[0], &all_msgs[1]];
        let canonical = HashMap::from([("verifier".into(), "verifier".into())]);
        let (children, tool_uses, _, _) = build_worker_children_and_stats(
            &member,
            &raw_steps,
            &all_msgs,
            &own_posts,
            "/repo",
            0,
            &canonical,
        );

        // 45 + 1 + 50 + 1 = 97 tools, all preserved even for Killed workers
        assert_eq!(tool_uses, 97);
        let first_report_idx = children
            .iter()
            .position(|c| c["t"] == "text" && c["text"] == post1.text)
            .expect("earlier round report should be interleaved in-place");
        let tools_before = children[..first_report_idx]
            .iter()
            .filter(|c| c["t"] == "tool")
            .count();
        let tools_after = children[first_report_idx + 1..]
            .iter()
            .filter(|c| c["t"] == "tool")
            .count();
        assert_eq!(tools_before, 46, "45 round-1 reads + round-1 SendMessage before report");
        assert_eq!(tools_after, 51, "50 round-2 commands + round-2 SendMessage after report");
    }

    #[test]
    fn encodes_inline_history_user_images_and_keeps_image_only_messages() {
        let steps = vec![
            json!({
                "userInput": {
                    "items": [{"text": "[Image #1] [Image #2] 问题多了。你自己找找吧"}],
                    "media": [
                        {
                            "mimeType": "image/jpeg",
                            "inlineData": "/9j/4AAQSkZJRg==",
                            "description": "[Image #1] screen1.jpg"
                        },
                        {
                            "mimeType": "image/png",
                            "thumbnail": "iVBORw0KGgo=",
                            "displayName": "screen2.png"
                        }
                    ]
                }
            }),
            json!({
                "userInput": {
                    "media": [
                        {
                            "mimeType": "image/png",
                            "inlineData": "iVBORw0KGgo=",
                            "displayName": "only-pic.png"
                        }
                    ]
                }
            }),
        ];
        let items = steps_to_mobile_items(&steps);
        assert_eq!(items.len(), 2);
        let imgs0 = items[0]["images"].as_array().unwrap();
        assert_eq!(imgs0.len(), 2);
        assert_eq!(imgs0[0]["n"], 1);
        assert_eq!(imgs0[0]["type"], "image/jpeg");
        assert_eq!(imgs0[0]["data"], "/9j/4AAQSkZJRg==");
        assert_eq!(imgs0[1]["n"], 2);
        assert_eq!(imgs0[1]["type"], "image/png");
        assert_eq!(imgs0[1]["name"], "screen2.png");

        assert_eq!(items[1]["t"], "user");
        assert_eq!(items[1]["text"], "");
        assert_eq!(items[1]["images"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn classifies_summary_statuses_preserving_canceled_and_error() {
        assert_eq!(classify_summary_status("running"), SummaryStatusKind::Running);
        assert_eq!(classify_summary_status("background"), SummaryStatusKind::Running);
        assert_eq!(classify_summary_status("waiting"), SummaryStatusKind::NeedsInput);
        assert_eq!(
            classify_summary_status("CASCADE_RUN_STATUS_WAITING_FOR_USER"),
            SummaryStatusKind::NeedsInput
        );
        assert_eq!(classify_summary_status("canceled"), SummaryStatusKind::Canceled);
        assert_eq!(
            classify_summary_status("CASCADE_RUN_STATUS_CANCELING"),
            SummaryStatusKind::Canceled
        );
        assert_eq!(classify_summary_status("error"), SummaryStatusKind::Error);
        assert_eq!(classify_summary_status("idle"), SummaryStatusKind::Idle);
        assert_eq!(classify_summary_status("standby"), SummaryStatusKind::Idle);
    }

    #[test]
    fn mobile_approval_encoding_includes_browser_titles_target_url_and_unified_policy() {
        let browser_mcp = PendingApproval {
            trajectory_id: "traj-br".into(),
            step_index: 12,
            variant: "mcp".into(),
            title: "approval.mcp".into(),
            detail: Some("browser_navigate".into()),
            command_line: None,
            path_uri: None,
            supports_scope: false,
            questions: None,
            permission_action: None,
            shell_name: None,
            mcp_server: Some("anticode-browser".into()),
            mcp_tool: Some("browser_navigate".into()),
            target_url: Some("https://example.com/login".into()),
        };
        let entry = PendingInteractionEntry {
            request_id: "traj-br:12:mcp".into(),
            approval: browser_mcp.clone(),
        };
        let encoded = encode_pending_interaction(&entry);
        assert_eq!(encoded["title"], "允许 AI 操控浏览器？");
        assert_eq!(encoded["mcpServer"], "anticode-browser");
        assert_eq!(encoded["mcpTool"], "browser_navigate");
        assert_eq!(encoded["targetUrl"], "https://example.com/login");
        assert_eq!(encoded["supportsBrowserSessionAutoAllow"], true);
        assert_eq!(encoded["always"], "本会话浏览器全自动放行");
        assert!(
            encoded["preview"]["text"]
                .as_str()
                .unwrap()
                .contains("https://example.com/login")
        );

        // Unified policy check (V3/V4/V5): deploy blocked under bypassPermissions,
        // V2 permission(command, bash) & browser L1 blocked under acceptEdits
        assert!(!crate::approval_policy::should_auto_approve(
            &browser_mcp,
            "acceptEdits"
        ));
        assert!(crate::approval_policy::should_auto_approve_with_options(
            &browser_mcp,
            "acceptEdits",
            ApprovalDecisionOptions {
                browser_session_auto_allow: true
            }
        ));

        let v2_shell = PendingApproval {
            trajectory_id: "traj-v5".into(),
            step_index: 2,
            variant: "permission".into(),
            title: "approval.permission".into(),
            detail: Some("rm -rf /tmp/x".into()),
            command_line: None,
            path_uri: None,
            supports_scope: true,
            questions: None,
            permission_action: Some("command".into()),
            shell_name: Some("bash".into()),
            mcp_server: None,
            mcp_tool: None,
            target_url: None,
        };
        assert!(!crate::approval_policy::should_auto_approve(
            &v2_shell,
            "acceptEdits"
        ));

        let deploy = PendingApproval {
            trajectory_id: "traj-v3".into(),
            step_index: 3,
            variant: "deploy".into(),
            title: "approval.deploy".into(),
            detail: Some("prod".into()),
            command_line: None,
            path_uri: None,
            supports_scope: false,
            questions: None,
            permission_action: None,
            shell_name: None,
            mcp_server: None,
            mcp_tool: None,
            target_url: None,
        };
        assert!(!crate::approval_policy::should_auto_approve(
            &deploy,
            "bypassPermissions"
        ));
    }
}
