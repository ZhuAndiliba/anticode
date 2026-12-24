//! BaoCode Link v2 workspace/session/chat/approval/quota bridge.
//!
//! Decoupled from Tauri's `AppState` via [`MobileHostBackend`] so the entire
//! wire protocol, trajectory codec, approval mapping, quota pool matching,
//! and choice selection logic can be thoroughly unit-tested in `anticode`.

use super::{
    pairing::now_epoch_ms,
    peer::{LinkPeerHandle, LinkRpcError, link_errors},
};
use crate::{
    chat::{self, ApprovalResponse, FileDiffItem, Model, PendingApproval, UserQuotaSummary},
    chat_ops::{ImageAttachment, SendOptions},
};
use anyhow::Result;
use base64::Engine as _;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Mutex, RwLock};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

const MAX_TOOL_OUTPUT_CHARS: usize = 64 * 1024;
const MAX_SESSIONS_LISTED: usize = 120;
const MAX_PROJECT_FILES: usize = 20_000;
const MAX_MOBILE_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_MOBILE_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const FOLLOW_POLL_ACTIVE_MS: u64 = 550;
const FOLLOW_POLL_IDLE_MS: u64 = 2_400;
const STATE_POLL_MS: u64 = 3_500;
const QUOTA_CACHE_TTL_MS: u64 = 30_000;
const WAITING_STATUS: &str = "CORTEX_STEP_STATUS_WAITING";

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

struct FollowedSession {
    host: String,
    cascade_id: Option<String>,
    window: Option<usize>,
    /// Index of the first item currently held by the phone when `window` paging is used.
    from_index: usize,
    last_sent_update: Option<Value>,
    last_visible_items: Vec<Value>,
    all_items: Vec<Value>,
    pending: Option<PendingInteractionEntry>,
    project_path: String,
    active_diffs: Vec<FileDiffItem>,
    force_fast_until_ms: u64,
    cancel_tx: tokio::sync::watch::Sender<bool>,
}

/// Per-connected-phone session bridge handling BaoCode Link v2 RPCs and live updates.
pub struct MobileSessionBridge {
    backend: Arc<dyn MobileHostBackend>,
    device_info_fn: Arc<dyn Fn() -> Value + Send + Sync>,
    peer: LinkPeerHandle,
    follows: Mutex<HashMap<String, FollowedSession>>,
    prefs: RwLock<HashMap<String, SessionPreferences>>,
    project_routes: RwLock<HashMap<String, (String, String)>>,
    drafts: RwLock<HashMap<String, DraftSession>>,
    real_to_draft: RwLock<HashMap<String, String>>,
    next_draft_seq: AtomicU64,
    run_tag: u64,
    kept_diffs: Mutex<HashMap<String, HashSet<String>>>,
    quota_cache: Mutex<HashMap<String, CachedQuota>>,
    taken_sends: Mutex<HashMap<String, Value>>,
    auto_approved_keys: Mutex<HashSet<String>>,
    last_state_json: Mutex<Option<Value>>,
    stop_tx: tokio::sync::watch::Sender<bool>,
}

impl MobileSessionBridge {
    pub fn new(
        backend: Arc<dyn MobileHostBackend>,
        device_info_fn: Arc<dyn Fn() -> Value + Send + Sync>,
        peer: LinkPeerHandle,
    ) -> Arc<Self> {
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let bridge = Arc::new(Self {
            backend,
            device_info_fn,
            peer,
            follows: Mutex::new(HashMap::new()),
            prefs: RwLock::new(HashMap::new()),
            project_routes: RwLock::new(HashMap::new()),
            drafts: RwLock::new(HashMap::new()),
            real_to_draft: RwLock::new(HashMap::new()),
            next_draft_seq: AtomicU64::new(1),
            run_tag: now_epoch_ms(),
            kept_diffs: Mutex::new(HashMap::new()),
            quota_cache: Mutex::new(HashMap::new()),
            taken_sends: Mutex::new(HashMap::new()),
            auto_approved_keys: Mutex::new(HashSet::new()),
            last_state_json: Mutex::new(None),
            stop_tx,
        });
        Self::spawn_state_watcher(Arc::clone(&bridge), stop_rx);
        bridge
    }

    pub async fn dispose(&self) {
        let _ = self.stop_tx.send(true);
        let mut follows = self.follows.lock().await;
        for (_, follow) in follows.drain() {
            let _ = follow.cancel_tx.send(true);
        }
    }

    fn spawn_state_watcher(bridge: Arc<Self>, mut stop_rx: tokio::sync::watch::Receiver<bool>) {
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(STATE_POLL_MS)) => {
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
            "keep" => self.handle_keep(&params).await,
            "undo" => self.handle_undo(&params).await,
            "download" | "upload" | "uploadPieces" | "extensions" | "edit" | "rewindPlan"
            | "startPlan" | "screenStatus" | "screenStream" | "polishPrompt" => Err(LinkRpcError::new(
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

        let mut sessions = Vec::new();
        for c in conversations {
            if c.summary.archived {
                continue;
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
            let real_sid = encode_session_id(&c.host, &c.summary.cascade_id);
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
            let status = map_summary_status(&c.summary.status);
            let pref = prefs.get(&phone_sid).or_else(|| prefs.get(&real_sid));
            let model = pref
                .and_then(|p| p.model.clone())
                .or_else(|| defaults.as_ref().map(|d| d.default_model.clone()))
                .filter(|m| !m.is_empty());
            let permission = pref
                .and_then(|p| p.permission.clone())
                .or_else(|| defaults.as_ref().map(|d| to_baocode_permission(&d.approval_policy).to_owned()))
                .filter(|p| !p.is_empty());
            let mut item = json!({
                "id": phone_sid,
                "project": pid,
                "title": if c.summary.title.trim().is_empty() { "新对话" } else { c.summary.title.trim() },
                "updated": updated_ms,
                "status": status,
                "unread": false,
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

        {
            let mut routes_guard = self.project_routes.write().await;
            routes_guard.extend(next_routes);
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
                    last_sent_update: Some(update.clone()),
                    last_visible_items: Vec::new(),
                    all_items: Vec::new(),
                    pending: None,
                    project_path,
                    active_diffs: Vec::new(),
                    force_fast_until_ms: 0,
                    cancel_tx,
                },
            );
            return Ok(update);
        };

        let snapshot = self
            .backend
            .fetch_trajectory(host.clone(), cascade_id.clone())
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

        let project_path = draft_project_path
            .filter(|s| !s.is_empty())
            .or_else(|| snapshot.workspace_paths.first().cloned())
            .unwrap_or_default();

        let (update, visible_items, all_items, from_index, pending, active_diffs) = self
            .build_session_update(&host, &session_id, &project_path, &snapshot, window, None)
            .await;

        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        self.follows.lock().await.insert(
            session_id.clone(),
            FollowedSession {
                host: host.clone(),
                cascade_id: Some(cascade_id.clone()),
                window,
                from_index,
                last_sent_update: Some(update.clone()),
                last_visible_items: visible_items,
                all_items,
                pending,
                project_path,
                active_diffs,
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

        Ok(update)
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
                        .insert(real_sid, sid.to_owned());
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
        let opts = SendOptions { effort, images };
        self.backend
            .dispatch_message(host.clone(), cascade_id.clone(), model, text, opts)
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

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
        self.backend
            .respond_approval(host.clone(), cascade_id.clone(), response)
            .await
            .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;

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
            self.backend
                .delete_conversation(host, cascade_id)
                .await
                .map_err(|e| LinkRpcError::new(link_errors::FAILED, format!("{e:#}")))?;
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

        let selected_model = pick_catalog_model(
            &models,
            pref.as_ref().and_then(|p| p.model.as_deref()),
            defaults.as_ref().map(|d| d.default_model.as_str()),
        );

        let mut choices = Vec::new();
        if !models.is_empty() {
            let options: Vec<Value> = models
                .iter()
                .map(|m| {
                    json!({
                        "id": m.id,
                        "label": m.label,
                        "group": model_group_key(&m.label),
                        "groupLabel": model_group_label(&m.label),
                    })
                })
                .collect();
            let mut c = json!({
                "kind": "model",
                "options": options,
            });
            if let Some(ref sm) = selected_model {
                c["selected"] = json!(sm);
            }
            choices.push(c);
        }

        let selected_effort = pref
            .as_ref()
            .and_then(|p| p.effort.clone())
            .or_else(|| {
                defaults
                    .as_ref()
                    .map(|d| d.default_effort.clone())
                    .filter(|e| !e.is_empty())
            })
            .unwrap_or_else(|| "medium".to_owned());
        choices.push(json!({
            "kind": "effort",
            "selected": selected_effort,
            "options": [
                { "id": "low", "label": "低", "description": "快速响应，轻度思考" },
                { "id": "medium", "label": "中", "description": "均衡速度与推理深度" },
                { "id": "high", "label": "高", "description": "深入思考，适合复杂问题" },
                { "id": "xhigh", "label": "极高", "description": "最大推理预算" },
            ],
        }));

        let selected_perm = pref
            .as_ref()
            .and_then(|p| p.permission.as_deref())
            .or_else(|| defaults.as_ref().map(|d| d.approval_policy.as_str()))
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

        (choices, selected_model)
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

    async fn build_session_update(
        &self,
        host: &str,
        session_id: &str,
        project_path: &str,
        snapshot: &RawTrajectorySnapshot,
        window: Option<usize>,
        existing_from: Option<usize>,
    ) -> (
        Value,
        Vec<Value>,
        Vec<Value>,
        usize,
        Option<PendingInteractionEntry>,
        Vec<FileDiffItem>,
    ) {
        let live = is_live_status(&snapshot.status);
        let all_items = steps_to_mobile_items_with_live(&snapshot.steps, project_path, live);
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
        (update, visible_items, all_items, from_index, pending, active_diffs)
    }

    async fn maybe_auto_approve(
        &self,
        host: &str,
        cascade_id: &str,
        session_id: &str,
        pending: &PendingInteractionEntry,
    ) -> bool {
        let perm = {
            let prefs = self.prefs.read().await;
            prefs.get(session_id).and_then(|p| p.permission.clone())
        };
        let Some(policy) = perm else {
            return false;
        };
        if pending.approval.variant == "askQuestion" || pending.approval.variant == "elicitation" {
            return false;
        }
        let allow = match to_baocode_permission(&policy) {
            "bypassPermissions" => true,
            "acceptEdits" => {
                pending.approval.variant != "runCommand" && pending.approval.variant != "deploy"
            }
            _ => false,
        };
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
        let (window, existing_from, project_path) = {
            let follows = self.follows.lock().await;
            let Some(f) = follows.get(session_id) else {
                return;
            };
            (f.window, Some(f.from_index), f.project_path.clone())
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
        let (full_update, visible_items, all_items, from_index, pending, active_diffs) = self
            .build_session_update(host, session_id, &eff_project, &snapshot, window, existing_from)
            .await;

        if let Some(ref p) = pending
            && self.maybe_auto_approve(host, cascade_id, session_id, p).await
        {
            return;
        }

        let outbound = {
            let mut follows = self.follows.lock().await;
            let Some(f) = follows.get_mut(session_id) else {
                return;
            };
            f.all_items = all_items;
            f.from_index = from_index;
            f.pending = pending;
            f.active_diffs = active_diffs;
            if !eff_project.is_empty() {
                f.project_path = eff_project;
            }
            if f.last_sent_update.as_ref() == Some(&full_update) {
                None
            } else {
                // Compute incremental tail update compatible with BaoCode LinkSessionMirror
                let common_prefix = f
                    .last_visible_items
                    .iter()
                    .zip(visible_items.iter())
                    .take_while(|(a, b)| a == b)
                    .count();
                let mut wire_update = full_update.clone();
                if common_prefix > 0 && common_prefix <= f.last_visible_items.len() {
                    wire_update["start"] = json!(common_prefix);
                    wire_update["items"] = json!(&visible_items[common_prefix..]);
                }
                f.last_visible_items = visible_items;
                f.last_sent_update = Some(full_update);
                Some(wire_update)
            }
        };
        if let Some(update) = outbound {
            self.peer.emit("session", Some(update));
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
    } else if lower.contains("running") || lower.contains("active") || lower.contains("streaming") {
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

fn parse_timestamp_ms(raw: &str) -> Option<u64> {
    if let Ok(n) = raw.trim().parse::<u64>() {
        return Some(if n < 10_000_000_000 { n * 1000 } else { n });
    }
    chat::parse_iso8601_to_unix_secs(raw).map(|s| s.max(0) as u64 * 1000)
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
    let mut items = Vec::new();
    let total = steps.len();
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

        // 1. User message
        if let Some(user_input) = step.get("userInput").and_then(Value::as_object) {
            let text = extract_user_text(user_input);
            if !text.is_empty() {
                items.push(json!({
                    "t": "user",
                    "text": text,
                }));
            }
            continue;
        }

        // 2. Planner response (thinking + assistant text)
        if let Some(planner) = step.get("plannerResponse").and_then(Value::as_object) {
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
                let cleaned = strip_next_button_tags(reply, live && is_last);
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
                let cleaned = strip_next_button_tags(text, false);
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

        // 5. Tool calls (legacy + modern CORTEX_STEP_TYPE_GENERIC)
        if let Some(tool_item) = step_to_mobile_tool_item(step, project_path) {
            items.push(tool_item);
        }
    }
    items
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

fn extract_user_text(user_input: &Map<String, Value>) -> String {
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

    let title = match a.variant.as_str() {
        "runCommand" => "允许执行命令？",
        "filePermission" => "允许访问文件？",
        "permission" => "允许执行权限操作？",
        "mcp" => "允许调用 MCP 工具？",
        "deploy" => "允许执行部署？",
        _ => "需要你的确认",
    };

    let mut obj = json!({
        "t": "approval",
        "id": entry.request_id,
        "title": title,
        "tool": a.variant,
    });
    if a.command_line.is_none()
        && let Some(ref detail) = a.detail
    {
        obj["reason"] = json!(detail);
    }
    if a.supports_scope {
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
    } else if let Some(ref text) = a.path_uri.as_ref().or(a.detail.as_ref()) {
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
}
