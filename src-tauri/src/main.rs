#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod notifications;
mod remote_dispatch;

use anticode::{
    browser, chat, chat_ops, conversation_index, diagnostics, draft_storage, file_candidates,
    files, git_ops, logging, ls, mobile_link, plugins, pricing,
    remote::{self, Remote, latest_version},
    remote_workspace, ssh, swarm, terminal, updater, usage_analytics, window_state, workspaces,
};
use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent, ipc::Channel};
use tauri_plugin_opener::OpenerExt;
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

type Projects = BTreeMap<String, Vec<String>>;
type ConversationCache = BTreeMap<String, Vec<chat::ConversationSummary>>;
type CommandResult<T> = std::result::Result<T, String>;

const HYDRATE_RETRY_BACKOFF: Duration = Duration::from_secs(15);
const HYDRATE_MAX_AUTO_RETRIES: u8 = 3;
const PROJECT_CACHE_TTL: Duration = Duration::from_secs(60);
const PROJECT_CACHE_ERROR_TTL: Duration = Duration::from_secs(10);
const PROJECT_CACHE_SMART_MISS_DEBOUNCE: Duration = Duration::from_secs(5);

#[derive(Default)]
struct HydrateState {
    hydrated: bool,
    failed_attempts: u8,
    last_attempt_at: Option<Instant>,
}

impl HydrateState {
    fn should_attempt(&self, authorized: bool, force_refresh: bool, now: Instant) -> bool {
        if !authorized {
            return false;
        }
        if force_refresh {
            return true;
        }
        if self.hydrated {
            return false;
        }
        if self.failed_attempts >= HYDRATE_MAX_AUTO_RETRIES {
            return false;
        }
        if let Some(last) = self.last_attempt_at
            && now.duration_since(last) < HYDRATE_RETRY_BACKOFF
        {
            return false;
        }
        true
    }

    fn record_outcome(&mut self, outcome: chat::HydrateOutcome, now: Instant) {
        match outcome {
            chat::HydrateOutcome::Skipped => {}
            chat::HydrateOutcome::Completed => {
                self.hydrated = true;
                self.failed_attempts = 0;
                self.last_attempt_at = Some(now);
            }
            chat::HydrateOutcome::AllLoadsFailed => {
                self.hydrated = false;
                self.failed_attempts = self.failed_attempts.saturating_add(1);
                self.last_attempt_at = Some(now);
            }
        }
    }

    fn reset(&mut self) {
        self.hydrated = false;
        self.failed_attempts = 0;
        self.last_attempt_at = None;
    }
}

#[derive(Default)]
struct DiscoveredProjectsCache {
    projects: Vec<chat::DiscoveredProject>,
    fetched_at: Option<Instant>,
    last_ok: bool,
}

impl DiscoveredProjectsCache {
    fn is_fresh(&self, force_refresh: bool, now: Instant) -> bool {
        if force_refresh {
            return false;
        }
        let Some(fetched_at) = self.fetched_at else {
            return false;
        };
        let ttl = if self.last_ok {
            PROJECT_CACHE_TTL
        } else {
            PROJECT_CACHE_ERROR_TTL
        };
        now.duration_since(fetched_at) < ttl
    }

    fn can_smart_miss_refresh(&self, has_unmatched: bool, now: Instant) -> bool {
        if !has_unmatched {
            return false;
        }
        match self.fetched_at {
            None => true,
            Some(fetched_at) => {
                now.duration_since(fetched_at) >= PROJECT_CACHE_SMART_MISS_DEBOUNCE
            }
        }
    }

    fn update(&mut self, fetched: chat::DiscoveredProjectsFetch, now: Instant) {
        if fetched.succeeded || self.projects.is_empty() {
            self.projects = fetched.projects;
        }
        self.fetched_at = Some(now);
        self.last_ok = fetched.succeeded;
    }

    fn reset(&mut self) {
        self.projects.clear();
        self.fetched_at = None;
        self.last_ok = false;
    }
}

struct AuthLoginState {
    authorized: AtomicBool,
    login_nonce_seq: AtomicU64,
    pending_login_nonce: AtomicU64,
}

impl AuthLoginState {
    fn new(authorized: bool) -> Self {
        Self {
            authorized: AtomicBool::new(authorized),
            login_nonce_seq: AtomicU64::new(0),
            pending_login_nonce: AtomicU64::new(0),
        }
    }

    fn is_authorized(&self) -> bool {
        self.authorized.load(Ordering::SeqCst)
    }

    fn begin_login_attempt(&self) -> u64 {
        let nonce = self.login_nonce_seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.pending_login_nonce.store(nonce, Ordering::SeqCst);
        nonce
    }

    fn clear_pending_login(&self) {
        self.pending_login_nonce.store(0, Ordering::SeqCst);
    }

    /// Returns `true` only on a `false -> true` transition.
    fn mark_authorized(&self) -> bool {
        let transitioned = !self.authorized.swap(true, Ordering::SeqCst);
        if transitioned {
            self.pending_login_nonce.store(0, Ordering::SeqCst);
        }
        transitioned
    }

    /// Returns `true` at most once per `false -> true` transition or per explicit login nonce.
    fn complete_login_attempt(&self, nonce: u64) -> bool {
        let transitioned = !self.authorized.swap(true, Ordering::SeqCst);
        let consumed = nonce != 0
            && self
                .pending_login_nonce
                .compare_exchange(nonce, 0, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok();
        transitioned || consumed
    }

    fn complete_current_login(&self) -> bool {
        let nonce = self.pending_login_nonce.load(Ordering::SeqCst);
        self.complete_login_attempt(nonce)
    }

    fn mark_logged_out(&self) {
        self.pending_login_nonce.store(0, Ordering::SeqCst);
        self.authorized.store(false, Ordering::SeqCst);
    }
}

struct HostSession {
    remote: Remote,
    auth: AuthLoginState,
    status_probe_lock: Mutex<()>,
    hydrate_lock: Mutex<()>,
    hydrate_state: Mutex<HydrateState>,
    project_discovery_lock: Mutex<()>,
    discovered_projects: Mutex<DiscoveredProjectsCache>,
    annotation_btw_ids: Mutex<std::collections::HashSet<String>>,
    project_cascades: Mutex<HashMap<String, String>>,
    active_cascades: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    file_mutations: Mutex<()>,
    conversation_index: conversation_index::BodyIndex,
}

impl HostSession {
    fn new(remote: Remote, authorized: bool) -> Self {
        Self {
            remote,
            auth: AuthLoginState::new(authorized),
            status_probe_lock: Mutex::new(()),
            hydrate_lock: Mutex::new(()),
            hydrate_state: Mutex::new(HydrateState::default()),
            project_discovery_lock: Mutex::new(()),
            discovered_projects: Mutex::new(DiscoveredProjectsCache::default()),
            annotation_btw_ids: Mutex::new(std::collections::HashSet::new()),
            project_cascades: Mutex::new(HashMap::new()),
            active_cascades: Mutex::new(HashMap::new()),
            file_mutations: Mutex::new(()),
            conversation_index: conversation_index::BodyIndex::default(),
        }
    }

    fn is_authorized(&self) -> bool {
        self.auth.is_authorized()
    }

    fn begin_login_attempt(&self) -> u64 {
        self.auth.begin_login_attempt()
    }

    fn clear_pending_login(&self) {
        self.auth.clear_pending_login();
    }

    async fn reset_sync_state(&self) {
        self.hydrate_state.lock().await.reset();
        self.discovered_projects.lock().await.reset();
        self.annotation_btw_ids.lock().await.clear();
    }

    async fn mark_authorized(&self) -> bool {
        if self.auth.mark_authorized() {
            self.reset_sync_state().await;
            true
        } else {
            false
        }
    }

    async fn complete_login_attempt(&self, nonce: u64) -> bool {
        if self.auth.complete_login_attempt(nonce) {
            self.reset_sync_state().await;
            true
        } else {
            false
        }
    }

    async fn complete_current_login(&self) -> bool {
        if self.auth.complete_current_login() {
            self.reset_sync_state().await;
            true
        } else {
            false
        }
    }

    async fn mark_logged_out(&self) {
        self.auth.mark_logged_out();
        self.reset_sync_state().await;
    }
}

async fn emit_app_and_remote_event(
    app: &AppHandle,
    remote_workspace: &remote_workspace::RemoteWorkspaceManager,
    event: &str,
    payload: serde_json::Value,
) {
    let _ = app.emit(event, payload.clone());
    remote_workspace.broadcast_host_event(event, payload).await;
}

struct Connection {
    endpoint: Arc<ssh::Host>,
    phase: ConnectionPhase,
}

enum ConnectionPhase {
    Connecting,
    Open(Arc<HostSession>),
}

struct ActiveStreamGuard(Arc<AtomicUsize>);

impl ActiveStreamGuard {
    fn acquire(counter: &Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self(Arc::clone(counter))
    }
}

impl Drop for ActiveStreamGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct CloseRequest {
    state: std::sync::Mutex<CloseRequestState>,
}

#[derive(Default)]
enum CloseRequestState {
    #[default]
    Idle,
    Pending {
        request_token: String,
        claim_token: Option<String>,
    },
    Closing,
}

#[derive(Debug, PartialEq, Eq)]
enum CloseRequestAction {
    AlreadyClosing,
    Hide,
    Notify,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CloseClaim {
    request_token: String,
    claim_token: String,
    active_stream_count: usize,
}

impl CloseRequest {
    fn request(&self, minimize_to_tray: bool) -> CloseRequestAction {
        let mut state = self.state.lock().unwrap();
        match &*state {
            CloseRequestState::Closing => CloseRequestAction::AlreadyClosing,
            // Repeat the wake-up without revoking a flow already running in the UI.
            CloseRequestState::Pending { .. } => CloseRequestAction::Notify,
            CloseRequestState::Idle if minimize_to_tray => CloseRequestAction::Hide,
            CloseRequestState::Idle => {
                *state = CloseRequestState::Pending {
                    request_token: Uuid::new_v4().to_string(),
                    claim_token: None,
                };
                CloseRequestAction::Notify
            }
        }
    }

    fn claim(&self, active_stream_count: usize) -> Option<CloseClaim> {
        let mut state = self.state.lock().unwrap();
        let CloseRequestState::Pending {
            request_token,
            claim_token,
        } = &mut *state
        else {
            return None;
        };
        // A new mount (or retry after a failed IPC) can reclaim the same request.
        let token = Uuid::new_v4().to_string();
        *claim_token = Some(token.clone());
        Some(CloseClaim {
            request_token: request_token.clone(),
            claim_token: token,
            active_stream_count,
        })
    }

    fn resolve(&self, request_token: &str, claim_token: &str, next: CloseRequestState) -> bool {
        let mut state = self.state.lock().unwrap();
        if !matches!(
            &*state,
            CloseRequestState::Pending {
                request_token: current_request,
                claim_token: Some(current_claim),
            } if current_request == request_token && current_claim == claim_token
        ) {
            return false;
        }
        *state = next;
        true
    }

    #[cfg(target_os = "macos")]
    fn is_closing(&self) -> bool {
        matches!(*self.state.lock().unwrap(), CloseRequestState::Closing)
    }

    fn exit_without_main_window(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if matches!(*state, CloseRequestState::Closing) {
            return false;
        }
        *state = CloseRequestState::Closing;
        true
    }
}

struct ActiveSubscription {
    id: u64,
    host: String,
    cancel: tokio::sync::watch::Sender<bool>,
    handle: tokio::task::JoinHandle<()>,
}

impl ActiveSubscription {
    fn stop(self) {
        let _ = self.cancel.send(true);
        self.handle.abort();
    }
}

#[derive(Clone)]
struct HtmlPreviewSession {
    host: String,
    base_dir: String,
    entry_html: String,
    project: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HtmlPreviewResponse {
    path: String,
    name: String,
    preview_url: String,
    raw_html: String,
    size_bytes: u64,
}

struct AppState {
    ssh: ssh::SshStore,
    ls: ls::LsManager,
    plugins: plugins::PluginHost,
    pricing: pricing::PricingStore,
    mobile_link: Arc<mobile_link::MobileLinkManager>,
    remote_workspace: Arc<remote_workspace::RemoteWorkspaceManager>,
    browser: Arc<browser::BrowserManager>,
    hosts: Arc<Mutex<HashMap<String, Connection>>>,
    workspaces: Mutex<workspaces::WorkspaceStore>,
    file_candidates: file_candidates::FileCandidateCache,
    conversations: Mutex<ConversationCache>,
    draft_storage: Mutex<()>,
    terminals: terminal::TerminalManager,
    active_streams: Arc<AtomicUsize>,
    active_subscription: Mutex<Option<ActiveSubscription>>,
    remote_subscriptions: Mutex<HashMap<u64, ActiveSubscription>>,
    next_subscription_id: std::sync::atomic::AtomicU64,
    last_restart_ms: Mutex<HashMap<String, u64>>,
    html_previews: Mutex<std::collections::VecDeque<(String, HtmlPreviewSession)>>,
    account_logins: Mutex<HashMap<String, tokio::task::JoinHandle<()>>>,
    dropped_paths: std::sync::Mutex<std::collections::VecDeque<PathBuf>>,
    minimize_to_tray: AtomicBool,
    tray_ready: AtomicBool,
    close_request: CloseRequest,
    pending_update: updater::PendingUpdateStore,
    window_state: Arc<window_state::WindowStateManager>,
}

#[derive(Serialize)]
struct Sidebar {
    hosts: Vec<ssh::Host>,
    projects: Projects,
    workspaces: workspaces::HostWorkspacesMap,
    invalidated: Vec<String>,
    settings: ssh::AppSettings,
    conversations: BTreeMap<String, Vec<chat::ConversationSummary>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum HostStatus {
    Starting,
    SignIn,
    Authorizing,
    Online,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
enum HostReadinessIssue {
    HttpsUnavailable,
    NotSignedIn,
    ModelCatalog,
    SharedDataConflict,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostReadiness {
    phase: HostStatus,
    files_ready: bool,
    language_server_version: String,
    language_server_update: Option<&'static str>,
    data_dir_mode: ssh::DataDirMode,
    app_data_dir: &'static str,
    ls_proxy: ssh::LsProxyRuntimeState,
    issue: Option<HostReadinessIssue>,
}

impl HostReadiness {
    fn new(phase: HostStatus, files_ready: bool, remote: &Remote) -> Self {
        let version = remote.version().to_owned();
        let update = (matches!(phase, HostStatus::Online) && ls::is_older_than_latest(&version))
            .then(latest_version);
        Self {
            language_server_version: version,
            language_server_update: update,
            data_dir_mode: remote.data_dir_mode(),
            app_data_dir: remote.app_data_dir(),
            ls_proxy: remote.ls_proxy_runtime_state(),
            phase,
            files_ready,
            issue: None,
        }
    }
}

fn error(err: anyhow::Error) -> String {
    if let Some(raw) = ssh::extract_host_key_error(&err) {
        logging::info("command returned SSH host key verification prompt");
        return raw;
    }
    if let Some(raw) = remote::extract_official_conflict_error(&err) {
        logging::info("shared data directory is in use by another Antigravity language server");
        return raw;
    }
    let message = format!("{err:#}");
    let preview: String = message.chars().take(400).collect();
    logging::error(&format!("command error: {preview}"));
    message
}

#[tauri::command]
async fn get_app_log_path() -> CommandResult<String> {
    Ok(logging::log_path()
        .map(|p| p.display().to_string())
        .unwrap_or_default())
}

#[tauri::command]
async fn log_frontend_error(message: String) -> CommandResult<()> {
    let preview: String = message.chars().take(800).collect();
    logging::error(&format!("frontend: {preview}"));
    Ok(())
}

async fn resolve_update_channel(
    app: &AppHandle,
    state: &AppState,
    channel: Option<String>,
) -> updater::UpdateChannel {
    if let Some(raw) = channel {
        return updater::UpdateChannel::parse(Some(&raw));
    }
    if let Ok(config_dir) = app.path().app_config_dir()
        && let Some(local_channel) = updater::load_local_update_channel(&config_dir).await
    {
        return local_channel;
    }
    let saved = state
        .ssh
        .get_settings()
        .await
        .map(|s| s.update_channel)
        .unwrap_or_default();
    updater::UpdateChannel::parse(Some(&saved))
}

#[tauri::command]
async fn get_local_update_channel(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CommandResult<updater::UpdateChannel> {
    Ok(resolve_update_channel(&app, &state, None).await)
}

#[tauri::command]
async fn set_local_update_channel(
    app: AppHandle,
    state: State<'_, AppState>,
    channel: String,
) -> CommandResult<updater::UpdateChannel> {
    let parsed = updater::UpdateChannel::parse(Some(&channel));
    let _guard = state.draft_storage.lock().await;
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|err| error(anyhow::Error::from(err)))?;
    updater::save_local_update_channel(&config_dir, parsed)
        .await
        .map_err(error)
}

#[tauri::command]
async fn get_local_minimize_to_tray(state: State<'_, AppState>) -> CommandResult<bool> {
    Ok(state.minimize_to_tray.load(Ordering::SeqCst))
}

#[tauri::command]
async fn set_local_minimize_to_tray(
    state: State<'_, AppState>,
    enabled: bool,
) -> CommandResult<bool> {
    let _guard = state.draft_storage.lock().await;
    let mut local_settings = state.ssh.get_settings().await.unwrap_or_default();
    local_settings.minimize_to_tray = enabled;
    let saved = state.ssh.save_settings(local_settings).await.map_err(error)?;
    state
        .minimize_to_tray
        .store(saved.minimize_to_tray, Ordering::SeqCst);
    Ok(saved.minimize_to_tray)
}

#[tauri::command]
async fn check_app_update(
    app: AppHandle,
    state: State<'_, AppState>,
    channel: Option<String>,
    timeout_ms: Option<u64>,
) -> CommandResult<Option<updater::SignedUpdateInfo>> {
    let effective_channel = resolve_update_channel(&app, &state, channel).await;
    updater::check_signed_update(&app, &state.pending_update, effective_channel, timeout_ms)
        .await
        .map_err(error)
}

#[tauri::command]
async fn install_app_update(
    state: State<'_, AppState>,
    update_id: u64,
    on_event: Channel<updater::UpdateDownloadEvent>,
) -> CommandResult<()> {
    updater::install_signed_update(&state.pending_update, update_id, on_event)
        .await
        .map_err(error)
}

#[tauri::command]
async fn check_github_release_fallback(
    app: AppHandle,
    state: State<'_, AppState>,
    channel: Option<String>,
) -> CommandResult<updater::FallbackUpdateCheck> {
    let effective_channel = resolve_update_channel(&app, &state, channel).await;
    updater::check_github_latest_release_for_channel(effective_channel)
        .await
        .map_err(error)
}

#[tauri::command]
async fn open_release_url(app: AppHandle, url: Option<String>) -> CommandResult<()> {
    let safe_url = updater::sanitize_release_url(url.as_deref());
    app.opener()
        .open_url(safe_url, None::<&str>)
        .map_err(|err| error(anyhow::Error::from(err)))
}

async fn projects_file(app: &AppHandle) -> Result<PathBuf> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir).await?;
    Ok(dir.join("projects.json"))
}

async fn save_projects(path: &Path, store: &workspaces::WorkspaceStore) -> Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    fs::write(&tmp, store.to_json_pretty()?).await?;
    if let Err(err) = fs::rename(&tmp, path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err.into());
    }
    Ok(())
}

fn conversation_cache_key(host: &str, app_data_dir: &str) -> String {
    format!("{host}::{app_data_dir}")
}

fn truncate_conversation_cache_preserving_source(
    list: &mut Vec<chat::ConversationSummary>,
    source_id: &str,
) {
    const LIMIT: usize = 80;
    if let Some(source_index) = list.iter().position(|c| c.cascade_id == source_id)
        && source_index >= LIMIT
    {
        list.swap(LIMIT - 1, source_index);
    }
    list.truncate(LIMIT);
}

async fn conversations_file(app: &AppHandle) -> Result<PathBuf> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir).await?;
    Ok(dir.join("conversations.json"))
}

async fn save_conversations(path: &Path, cache: &ConversationCache) -> Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    fs::write(&tmp, serde_json::to_vec_pretty(cache)?).await?;
    if let Err(err) = fs::rename(&tmp, path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err.into());
    }
    Ok(())
}

#[cfg(test)]
fn filter_visible_projects(projects: &Projects, settings: &ssh::AppSettings) -> Projects {
    let mut filtered = Projects::new();
    for (host, paths) in projects {
        let visible: Vec<String> = paths
            .iter()
            .filter(|path| !settings.is_project_hidden(host, path))
            .cloned()
            .collect();
        if !visible.is_empty() {
            filtered.insert(host.clone(), visible);
        }
    }
    filtered
}

fn sanitize_btw_cascade_id(cascade_id: &str) -> Result<String> {
    let trimmed = cascade_id.trim();
    if trimmed.is_empty()
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.chars().any(char::is_control)
    {
        bail!("Invalid conversation ID for /btw threads.");
    }
    let cleaned: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(128)
        .collect();
    let final_id = cleaned.trim_matches(['_', '.']);
    if final_id.is_empty() {
        bail!("Invalid conversation ID for /btw threads.");
    }
    Ok(final_id.to_owned())
}

async fn btw_dir(app: &AppHandle) -> Result<PathBuf> {
    let dir = app.path().app_data_dir()?.join("btw");
    fs::create_dir_all(&dir).await?;
    Ok(dir)
}

async fn btw_threads_file(app: &AppHandle, cascade_id: &str) -> Result<PathBuf> {
    let safe_id = sanitize_btw_cascade_id(cascade_id)?;
    let dir = btw_dir(app).await?;
    Ok(dir.join(format!("{safe_id}.json")))
}

async fn effective_data_dir_name(state: &AppState, host: &str) -> Result<&'static str> {
    if let Ok(sess) = session(state, host).await {
        return Ok(sess.remote.app_data_dir());
    }
    Ok(state
        .ssh
        .get_settings()
        .await?
        .effective_app_data_dir(host))
}

fn normalize_optional_effort(effort: Option<String>) -> Option<String> {
    effort.and_then(|raw| {
        let trimmed = raw.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    })
}

async fn configured_response_language(state: &AppState) -> Option<String> {
    let raw = state.ssh.get_settings().await.ok()?.response_language;
    let clean = ssh::sanitize_response_language(&raw);
    (!clean.is_empty()).then_some(clean)
}

async fn resolve_effective_approval_policy(
    state: &AppState,
    approval_policy: Option<String>,
) -> String {
    if let Some(raw) = approval_policy
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return chat::normalize_approval_policy(raw).to_owned();
    }
    let configured = state
        .ssh
        .get_settings()
        .await
        .map(|s| s.approval_policy)
        .unwrap_or_default();
    chat::normalize_approval_policy(&configured).to_owned()
}

fn fallback_title_from_input(text: &str) -> String {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut title: String = clean.chars().take(48).collect();
    if clean.chars().count() > 48 {
        title.push('…');
    }
    title
}

async fn stop_subscription_for_host(state: &AppState, host: &str) {
    let mut active = state.active_subscription.lock().await;
    if active.as_ref().is_some_and(|sub| sub.host == host)
        && let Some(sub) = active.take()
    {
        sub.stop();
    }
    drop(active);
    let mut remotes = state.remote_subscriptions.lock().await;
    let keys: Vec<u64> = remotes
        .iter()
        .filter(|(_, sub)| sub.host == host)
        .map(|(k, _)| *k)
        .collect();
    for k in keys {
        if let Some(sub) = remotes.remove(&k) {
            sub.stop();
        }
    }
}

async fn is_host_session_still_current(
    hosts: &Mutex<HashMap<String, Connection>>,
    host: &str,
    expected: &Arc<HostSession>,
) -> bool {
    if expected.remote.closed() {
        return false;
    }
    let guard = hosts.lock().await;
    matches!(
        guard.get(host).map(|c| &c.phase),
        Some(ConnectionPhase::Open(cur)) if Arc::ptr_eq(cur, expected)
    )
}

async fn is_host_currently_open(
    hosts: &Mutex<HashMap<String, Connection>>,
    host: &str,
) -> bool {
    let guard = hosts.lock().await;
    matches!(
        guard.get(host).map(|c| &c.phase),
        Some(ConnectionPhase::Open(cur)) if !cur.remote.closed()
    )
}

async fn disconnect_host_internal(
    state: &AppState,
    host: &str,
    close_terminals: bool,
) -> Result<()> {
    stop_subscription_for_host(state, host).await;
    let session = {
        let mut hosts = state.hosts.lock().await;
        if matches!(
            hosts.get(host).map(|connection| &connection.phase),
            Some(ConnectionPhase::Connecting)
        ) {
            bail!("Wait for host startup to finish before disconnecting.");
        }
        hosts.remove(host)
    };
    if close_terminals {
        state.terminals.close_host(host).await;
    }
    if let Some(Connection {
        phase: ConnectionPhase::Open(session),
        ..
    }) = session
    {
        state
            .browser
            .cleanup_host(host, Some(&session.remote))
            .await;
        if let Some(ls_port) = session.remote.local_ls_port() {
            state.browser.unblock_local_port(ls_port);
        }
        session.remote.close().await?;
    } else {
        state.browser.cleanup_host(host, None).await;
    }
    Ok(())
}

#[tauri::command]
async fn sidebar(state: State<'_, AppState>) -> CommandResult<Sidebar> {
    Box::pin(async {
        let (hosts, invalidated) = {
            let mut connections = state.hosts.lock().await;
            let hosts = state.ssh.list_targets().await.map_err(error)?;
            let invalidated = stale_hosts(&connections, &hosts);
            for alias in &invalidated {
                if let Some(Connection {
                    phase: ConnectionPhase::Open(session),
                    ..
                }) = connections.remove(alias)
                {
                    let browser_mgr = Arc::clone(&state.browser);
                    let alias_owned = alias.clone();
                    tauri::async_runtime::spawn(async move {
                        browser_mgr
                            .cleanup_host(&alias_owned, Some(&session.remote))
                            .await;
                        if let Some(ls_port) = session.remote.local_ls_port() {
                            browser_mgr.unblock_local_port(ls_port);
                        }
                        let _ = session.remote.close().await;
                    });
                }
            }
            (hosts, invalidated)
        };
        for alias in &invalidated {
            stop_subscription_for_host(&state, alias).await;
            state.terminals.close_host(alias).await;
        }
        let settings = state.ssh.get_settings().await.map_err(error)?;
        let conversations = {
            let guard = state.conversations.lock().await;
            let mut per_host = BTreeMap::new();
            for host in &hosts {
                let data_dir = settings.effective_app_data_dir(&host.alias);
                let key = conversation_cache_key(&host.alias, data_dir);
                if let Some(items) = guard.get(&key)
                    && !items.is_empty()
                {
                    per_host.insert(host.alias.clone(), items.clone());
                }
            }
            per_host
        };
        let (projects, workspaces) = {
            let store = state.workspaces.lock().await;
            (
                store.legacy_visible_projects_map(&settings),
                store.filter_visible(&settings),
            )
        };
        Ok(Sidebar {
            hosts,
            projects,
            workspaces,
            invalidated,
            settings,
            conversations,
        })
    })
    .await
}

fn stale_hosts(connections: &HashMap<String, Connection>, hosts: &[ssh::Host]) -> Vec<String> {
    connections
        .iter()
        .filter(|(_, connection)| !hosts.contains(connection.endpoint.as_ref()))
        .map(|(alias, _)| alias.clone())
        .collect()
}

#[tauri::command]
async fn get_app_settings(state: State<'_, AppState>) -> CommandResult<ssh::AppSettings> {
    state.ssh.get_settings().await.map_err(error)
}

#[tauri::command]
async fn save_app_settings(
    state: State<'_, AppState>,
    settings: ssh::AppSettings,
) -> CommandResult<ssh::AppSettings> {
    let saved = {
        let _guard = state.draft_storage.lock().await;
        state.ssh.save_settings(settings).await.map_err(error)?
    };
    state
        .minimize_to_tray
        .store(saved.minimize_to_tray, Ordering::SeqCst);
    let next_mode = browser::BrowserEngineMode::from_str_lossy(&saved.browser_engine_mode);
    if state.browser.engine_mode() != next_mode {
        state.browser.set_engine_mode(next_mode);
        let status = state.browser.engine_status().await;
        state.browser.emit_engine_changed(&status);
        if status.native_supported || status.chrome_installed {
            register_browser_mcp_for_connected_hosts(&state).await;
        }
    }
    sync_reply_suggestions_for_connected_hosts(&state, &saved).await;
    Ok(saved)
}

#[tauri::command]
async fn scan_local_targets(state: State<'_, AppState>) -> CommandResult<Vec<ssh::Host>> {
    Ok(state.ssh.scan_local_targets().await)
}

#[tauri::command]
async fn save_ssh_host(
    app: AppHandle,
    state: State<'_, AppState>,
    input: ssh::SshHostInput,
) -> CommandResult<ssh::Host> {
    Box::pin(async {
        let previous_alias = input
            .previous_alias
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let old_lookup = previous_alias
            .as_deref()
            .unwrap_or(input.alias.trim())
            .to_owned();
        let old_settings = state.ssh.resolve_settings(&old_lookup).await.ok();
        let saved = state.ssh.save_ssh_host(input).await?;
        if let Some(old) = old_settings {
            ssh::evict_pooled_connection(&old).await;
        }

        if let Some(prev) = previous_alias.as_deref()
            && prev != saved.alias
        {
            // Migrate projects.json key when SSH alias is renamed
            let mut store = state.workspaces.lock().await;
            let mut next = store.clone();
            if next.rename_host(prev, &saved.alias) {
                save_projects(&projects_file(&app).await?, &next).await?;
                *store = next;
            }
            drop(store);

            let _ = state.ls.rename_host(prev, &saved.alias).await;
            let _ = state
                .ssh
                .update_default_target_if_matches(prev, &saved.alias)
                .await;
            let _ = disconnect_host_internal(&state, prev, true).await;
        } else {
            // If edited host was open with stale connection details, drop old session cleanly
            let should_disconnect = {
                let hosts = state.hosts.lock().await;
                hosts.contains_key(&saved.alias)
            };
            if should_disconnect {
                let _ = disconnect_host_internal(&state, &saved.alias, false).await;
            }
        }

        Ok(saved)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn delete_ssh_host(
    app: AppHandle,
    state: State<'_, AppState>,
    alias: String,
) -> CommandResult<()> {
    Box::pin(async {
        let alias = alias.trim().to_owned();
        if alias.eq_ignore_ascii_case(ssh::LOCAL_ALIAS)
            || alias.to_ascii_lowercase().starts_with(ssh::WSL_PREFIX)
        {
            bail!("Built-in local and WSL targets cannot be deleted.");
        }
        let old_settings = state.ssh.resolve_settings(&alias).await.ok();
        disconnect_host_internal(&state, &alias, true).await?;
        if let Some(old) = old_settings {
            ssh::evict_pooled_connection(&old).await;
        }
        state.ssh.delete_ssh_host(&alias).await?;

        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        if next.remove_host(&alias) {
            save_projects(&projects_file(&app).await?, &next).await?;
            *store = next;
        }
        drop(store);

        let _ = state.ls.remove_host(&alias).await;
        let _ = state
            .ssh
            .update_default_target_if_matches(&alias, ssh::LOCAL_ALIAS)
            .await;
        Ok(())
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn test_ssh_host(state: State<'_, AppState>, alias: String) -> CommandResult<String> {
    Box::pin(state.ssh.test_ssh_host(&alias))
        .await
        .map_err(error)
}

#[tauri::command]
async fn respond_ssh_auth_prompt(
    request_id: String,
    answers: Option<Vec<String>>,
    cancelled: Option<bool>,
) -> CommandResult<bool> {
    let reply = if cancelled.unwrap_or(false) {
        ssh::SshAuthReply::Cancel
    } else {
        ssh::SshAuthReply::Submit(ssh::SensitiveAnswers::new(answers.unwrap_or_default()))
    };
    Ok(ssh::global_auth_broker().respond(&request_id, reply))
}

#[tauri::command]
async fn app_ssh_public_key(state: State<'_, AppState>) -> CommandResult<String> {
    state.ssh.app_public_key().await.map_err(error)
}

#[tauri::command]
async fn regenerate_app_ssh_key(state: State<'_, AppState>) -> CommandResult<String> {
    state.ssh.regenerate_app_key().await.map_err(error)
}

#[tauri::command]
async fn list_known_hosts(state: State<'_, AppState>) -> CommandResult<Vec<ssh::KnownHostRecord>> {
    state.ssh.list_known_hosts().await.map_err(error)
}

#[tauri::command]
async fn trust_ssh_host_key(
    state: State<'_, AppState>,
    hostname: String,
    port: u16,
    public_key: String,
) -> CommandResult<()> {
    state
        .ssh
        .trust_host_key(&hostname, port, &public_key)
        .await
        .map(|_| ())
        .map_err(error)
}

#[tauri::command]
async fn remove_known_host(state: State<'_, AppState>, endpoint: String) -> CommandResult<()> {
    state.ssh.remove_known_host(&endpoint).await.map_err(error)
}

#[tauri::command]
async fn ls_status(state: State<'_, AppState>, host: String) -> CommandResult<ls::LsStatus> {
    Box::pin(async {
        logging::info(&format!("ls_status host={host}"));
        let target = state.ssh.resolve_target(&host).await?;
        state.ls.status(&target).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn ls_fetch_official_releases(
    state: State<'_, AppState>,
) -> CommandResult<Vec<ls::LsReleaseItem>> {
    Box::pin(async {
        let proxy = state
            .ssh
            .get_settings()
            .await
            .map(|s| s.effective_ls_proxy(ssh::LOCAL_ALIAS))
            .unwrap_or_default();
        ls::fetch_official_releases(&proxy).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn ls_install(
    state: State<'_, AppState>,
    host: String,
    version: String,
    execution_id: Option<String>,
    on_progress: Channel<ls::LsInstallProgress>,
) -> CommandResult<ls::LsStatus> {
    Box::pin(async {
        logging::info(&format!("ls_install host={host} version={version}"));
        let target = state.ssh.resolve_target(&host).await?;
        let proxy = state
            .ssh
            .get_settings()
            .await
            .map(|s| s.effective_ls_proxy(&host))
            .unwrap_or_default();
        state
            .ls
            .install(
                &target,
                &version,
                execution_id.as_deref(),
                &proxy,
                move |progress| {
                    let _ = on_progress.send(progress);
                },
            )
            .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn ls_import_official(
    state: State<'_, AppState>,
    host: String,
    candidate_path: String,
    version: Option<String>,
) -> CommandResult<ls::LsStatus> {
    Box::pin(async {
        logging::info(&format!("ls_import_official host={host}"));
        let target = state.ssh.resolve_target(&host).await?;
        state
            .ls
            .import_official(&target, &candidate_path, version.as_deref())
            .await
    })
    .await
    .map_err(error)
}

async fn switch_connected_version(
    state: &AppState,
    host: &str,
    target: ssh::ResolvedTarget,
    target_version: &str,
    stage_latest_first: bool,
) -> Result<()> {
    let (endpoint, previous, was_authorized) = {
        let mut hosts = state.hosts.lock().await;
        let connection = hosts.get_mut(host).context("Connect to the host first.")?;
        let ConnectionPhase::Open(previous) = &connection.phase else {
            bail!("Wait for host startup to finish.");
        };
        if target.host != *connection.endpoint || previous.remote.closed() {
            bail!("Reconnect to the host before switching the language server version.");
        }
        let _probe_guard = previous
            .status_probe_lock
            .try_lock()
            .context("Sign-in is still pending.")?;
        let authorized = previous.is_authorized();
        if stage_latest_first && !authorized {
            bail!("Sign in before updating the language server.");
        }
        if previous
            .active_cascades
            .try_lock()?
            .values()
            .any(|lock| lock.try_lock().is_err())
            || previous.file_mutations.try_lock().is_err()
        {
            bail!("Wait for the current chat or file operation to finish before switching.");
        }
        drop(_probe_guard);
        let previous = previous.clone();
        let endpoint = Arc::new(target.host.clone());
        connection.endpoint = endpoint.clone();
        connection.phase = ConnectionPhase::Connecting;
        (endpoint, previous, authorized)
    };
    if let Some(prev) = state.account_logins.lock().await.remove(host) {
        prev.abort();
    }

    let prev_version = previous.remote.version().to_owned();
    let prev_mode = previous.remote.data_dir_mode();
    let prev_proxy = previous.remote.ls_proxy().clone();
    let next_proxy = state
        .ssh
        .get_settings()
        .await
        .map(|s| s.effective_ls_proxy(host))
        .unwrap_or_else(|_| prev_proxy.clone());
    let prev_custom_path = state.ls.custom_path(host).await.ok().flatten();
    let mut stopping = false;

    let result = async {
        if stage_latest_first {
            previous.remote.stage_upgrade(&state.ls).await?;
        }
        stopping = true;
        previous.remote.stop_for_upgrade().await?;

        let remote = Remote::connect_target_version(
            target.clone(),
            &state.ls,
            target_version,
            None,
            prev_mode,
            &next_proxy,
        )
        .await?;

        let health = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if remote.closed() {
                    bail!("The switched language server exited during health check.");
                }
                if was_authorized {
                    if remote.waiting_for_callback() {
                        bail!("The switched language server did not resume the existing sign-in.");
                    }
                    if let Ok(status) = remote.unary("GetUserStatus", json!({})).await
                        && chat::catalog_ready(&status)
                    {
                        return Ok(());
                    }
                } else if remote.waiting_for_callback()
                    || remote.unary("GetStatus", json!({})).await.is_ok()
                {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        })
        .await
        .context("Timed out checking the switched language server health");

        match health {
            Ok(Ok(())) => {
                remote.activate_version(&state.ls, &target).await?;
                Ok(remote)
            }
            Ok(Err(err)) => {
                let _ = remote.close().await;
                Err(err)
            }
            Err(err) => {
                let _ = remote.close().await;
                Err(err)
            }
        }
    }
    .await;

    match result {
        Ok(remote) => {
            let prev_ls_port = previous.remote.local_ls_port();
            let next_ls_port = remote.local_ls_port();
            let new_session = Arc::new(HostSession::new(remote, was_authorized));
            {
                let mut hosts = state.hosts.lock().await;
                let connection = hosts
                    .get_mut(host)
                    .filter(|connection| Arc::ptr_eq(&endpoint, &connection.endpoint))
                    .context("Host settings changed during the language server switch.")?;
                connection.phase = ConnectionPhase::Open(Arc::clone(&new_session));
            }
            if let Some(old_port) = prev_ls_port {
                state.browser.unblock_local_port(old_port);
            }
            if let Some(new_port) = next_ls_port {
                state.browser.block_local_port(new_port);
            }
            let browser_mgr = Arc::clone(&state.browser);
            let ssh_store = state.ssh.clone();
            let hosts_ref = Arc::clone(&state.hosts);
            let host_owned = host.to_owned();
            tokio::spawn(async move {
                if !is_host_session_still_current(&hosts_ref, &host_owned, &new_session).await {
                    return;
                }
                if let Ok(settings) = ssh_store.get_settings().await {
                    let enabled = browser::tunnel::should_enable_managed_reply_suggestions(
                        settings.show_reply_suggestions,
                        &settings.reply_suggestion_source,
                    );
                    if let Err(err) = browser_mgr
                        .sync_reply_suggestions_for_host(
                            &target,
                            new_session.remote.app_data_dir(),
                            enabled,
                        )
                        .await
                    {
                        logging::info(&format!(
                            "managed reply suggestions sync after LS switch skipped for host={host_owned}: {err:#}"
                        ));
                    } else if !is_host_session_still_current(&hosts_ref, &host_owned, &new_session)
                        .await
                        && !is_host_currently_open(&hosts_ref, &host_owned).await
                    {
                        browser_mgr.cleanup_host(&host_owned, None).await;
                        return;
                    }
                }
                if !browser_mgr.is_runtime_available().await {
                    return;
                }
                if let Err(err) = browser_mgr
                    .reregister_mcp_for_host(&target, &new_session.remote)
                    .await
                {
                    logging::info(&format!(
                        "browser MCP auto-registration after LS switch skipped/failed for host={host_owned}: {err:#}"
                    ));
                } else if !is_host_session_still_current(&hosts_ref, &host_owned, &new_session)
                    .await
                    && !is_host_currently_open(&hosts_ref, &host_owned).await
                {
                    browser_mgr.cleanup_host(&host_owned, None).await;
                }
            });
            Ok(())
        }
        Err(err) => {
            let rollback_remote = if stopping {
                let rollback_ver = if prev_version == "custom" {
                    ""
                } else {
                    prev_version.as_str()
                };
                Remote::connect_target_version(
                    target,
                    &state.ls,
                    rollback_ver,
                    prev_custom_path.as_deref(),
                    prev_mode,
                    &prev_proxy,
                )
                .await
                .ok()
            } else {
                None
            };
            let mut hosts = state.hosts.lock().await;
            if let Some(connection) = hosts
                .get_mut(host)
                .filter(|connection| Arc::ptr_eq(&endpoint, &connection.endpoint))
            {
                if let Some(restored) = rollback_remote {
                    connection.phase =
                        ConnectionPhase::Open(Arc::new(HostSession::new(restored, was_authorized)));
                } else if stopping {
                    hosts.remove(host);
                } else {
                    connection.phase = ConnectionPhase::Open(previous);
                }
            }
            Err(err)
        }
    }
}

#[tauri::command]
async fn ls_activate(
    state: State<'_, AppState>,
    host: String,
    version: String,
) -> CommandResult<ls::LsStatus> {
    Box::pin(async {
        logging::info(&format!("ls_activate host={host} version={version}"));
        let version = ls::validate_version(&version)?;
        let target = state.ssh.resolve_target(&host).await?;
        state.ls.verify_version_installed(&target, &version).await?;

        let is_connected = {
            let hosts = state.hosts.lock().await;
            match hosts.get(&host).map(|c| &c.phase) {
                Some(ConnectionPhase::Connecting) => {
                    bail!("Wait for host startup to finish before switching versions.");
                }
                Some(ConnectionPhase::Open(session)) if !session.remote.closed() => {
                    Some(session.remote.version().to_owned())
                }
                _ => None,
            }
        };

        if let Some(current_ver) = is_connected {
            let has_custom = state.ls.custom_path(&host).await?.is_some();
            if current_ver != version || has_custom {
                Box::pin(switch_connected_version(
                    &state,
                    &host,
                    target.clone(),
                    &version,
                    false,
                ))
                .await?;
            }
        }
        state.ls.activate_marker_only(&target, &version).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn ls_uninstall(
    state: State<'_, AppState>,
    host: String,
    version: String,
) -> CommandResult<ls::LsStatus> {
    Box::pin(async {
        logging::info(&format!("ls_uninstall host={host} version={version}"));
        let running_version = {
            let hosts = state.hosts.lock().await;
            hosts
                .get(&host)
                .and_then(|connection| match &connection.phase {
                    ConnectionPhase::Open(session) if !session.remote.closed() => {
                        Some(session.remote.version().to_owned())
                    }
                    _ => None,
                })
        };
        let target = state.ssh.resolve_target(&host).await?;
        state
            .ls
            .uninstall(&target, &version, running_version.as_deref())
            .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn ls_set_custom_path(
    state: State<'_, AppState>,
    host: String,
    path: Option<String>,
) -> CommandResult<ls::LsStatus> {
    Box::pin(async {
        logging::info(&format!("ls_set_custom_path host={host}"));
        let target = state.ssh.resolve_target(&host).await?;
        state.ls.set_custom_path(&target, path.as_deref()).await
    })
    .await
    .map_err(error)
}

async fn validate_host_directory_path(
    state: &AppState,
    host: &str,
    raw_path: &str,
) -> Result<String> {
    let path = raw_path.trim().to_owned();
    let targets = state.ssh.list_targets().await?;
    let target = targets
        .iter()
        .find(|entry| entry.alias == host)
        .context("This target client is not configured.")?;
    match target.kind {
        ssh::TargetKind::Wsl | ssh::TargetKind::Ssh => {
            if !path.starts_with('/') {
                bail!("WSL / SSH 目标请输入 Linux 绝对路径，例如 /home/me/project。");
            }
        }
        ssh::TargetKind::Local => {
            #[cfg(windows)]
            if !chat::is_windows_drive_path(&path) {
                bail!("Windows 本机请输入绝对路径，例如 D:\\code\\antigravity-desktop。");
            }
            #[cfg(not(windows))]
            if !path.starts_with('/') {
                bail!("本机目标请输入绝对路径，例如 /home/me/project。");
            }
        }
    }
    if path.is_empty()
        || path.chars().any(char::is_control)
        || path.split(['/', '\\']).any(|seg| seg == "..")
    {
        bail!("工作区目录路径无效，不允许包含控制字符或上级目录遍历（..）。");
    }
    chat::workspace_uri(&path)?;
    Ok(ssh::clean_project_path_for_storage(&path))
}

#[tauri::command]
async fn add_project(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    path: String,
) -> CommandResult<()> {
    Box::pin(async {
        let path = validate_host_directory_path(&state, &host, &path).await?;
        let mut settings = state.ssh.get_settings().await?;
        if settings.is_project_hidden(&host, &path) {
            settings.unhide_project(&host, &path);
            let _ = state.ssh.save_settings(settings).await?;
        }
        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        if next.ensure_single_project(&host, &path) {
            save_projects(&projects_file(&app).await?, &next).await?;
            *store = next;
        }
        Ok(())
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn hide_project(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    path: String,
) -> CommandResult<ssh::AppSettings> {
    Box::pin(async {
        let host = host.trim().to_owned();
        let path = path.trim().to_owned();
        if host.is_empty() || path.is_empty() {
            bail!("Host and project path cannot be empty.");
        }
        let mut settings = state.ssh.get_settings().await?;
        settings.hide_project(&host, &path);
        let saved = state.ssh.save_settings(settings).await?;

        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        if next.hide_project_path(&host, &path) {
            save_projects(&projects_file(&app).await?, &next).await?;
            *store = next;
        }
        Ok(saved)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn unhide_project(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    path: String,
) -> CommandResult<ssh::AppSettings> {
    Box::pin(async {
        let host = host.trim().to_owned();
        let path = path.trim().to_owned();
        if host.is_empty() || path.is_empty() {
            bail!("Host and project path cannot be empty.");
        }
        let mut settings = state.ssh.get_settings().await?;
        settings.unhide_project(&host, &path);
        let saved = state.ssh.save_settings(settings).await?;

        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        if next.ensure_single_project(&host, &path) {
            save_projects(&projects_file(&app).await?, &next).await?;
            *store = next;
        }
        Ok(saved)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn list_host_workspaces(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<Vec<workspaces::Workspace>> {
    let settings = state.ssh.get_settings().await.map_err(error)?;
    Ok(state
        .workspaces
        .lock()
        .await
        .visible_for_host(&host, &settings))
}

#[tauri::command]
async fn list_host_directories(
    state: State<'_, AppState>,
    host: String,
    path: Option<String>,
    include_hidden: Option<bool>,
    limit: Option<usize>,
) -> CommandResult<files::HostDirListing> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        files::list_host_directories(
            &target,
            path.as_deref(),
            include_hidden.unwrap_or(false),
            limit,
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn create_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    paths: Vec<String>,
    name: Option<String>,
    primary_path: Option<String>,
) -> CommandResult<workspaces::Workspace> {
    Box::pin(async {
        if paths.is_empty() {
            bail!("工作区至少需要包含一个目录。");
        }
        let mut validated_paths = Vec::with_capacity(paths.len());
        for raw in paths {
            validated_paths.push(validate_host_directory_path(&state, &host, &raw).await?);
        }
        let validated_primary = match primary_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => Some(validate_host_directory_path(&state, &host, p).await?),
            None => None,
        };

        let mut settings = state.ssh.get_settings().await?;
        let mut settings_dirty = false;
        for p in validated_paths.iter().chain(validated_primary.iter()) {
            if settings.is_project_hidden(&host, p) {
                settings.unhide_project(&host, p);
                settings_dirty = true;
            }
        }
        if settings_dirty {
            let _ = state.ssh.save_settings(settings).await?;
        }

        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        let created = next.create_workspace(&host, validated_paths, name, validated_primary)?;
        save_projects(&projects_file(&app).await?, &next).await?;
        *store = next;
        Ok(created)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn rename_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    workspace_id: String,
    name: String,
) -> CommandResult<workspaces::Workspace> {
    Box::pin(async {
        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        let updated = next.rename_workspace(&host, &workspace_id, &name)?;
        save_projects(&projects_file(&app).await?, &next).await?;
        *store = next;
        Ok(updated)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn add_workspace_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    workspace_id: String,
    path: String,
) -> CommandResult<workspaces::Workspace> {
    Box::pin(async {
        let validated = validate_host_directory_path(&state, &host, &path).await?;
        let mut settings = state.ssh.get_settings().await?;
        if settings.is_project_hidden(&host, &validated) {
            settings.unhide_project(&host, &validated);
            let _ = state.ssh.save_settings(settings).await?;
        }

        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        let updated = next.add_dir(&host, &workspace_id, &validated)?;
        save_projects(&projects_file(&app).await?, &next).await?;
        *store = next;
        Ok(updated)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn remove_workspace_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    workspace_id: String,
    path: String,
) -> CommandResult<workspaces::Workspace> {
    Box::pin(async {
        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        let updated = next.remove_dir(&host, &workspace_id, &path)?;
        save_projects(&projects_file(&app).await?, &next).await?;
        *store = next;
        Ok(updated)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn set_workspace_primary_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    workspace_id: String,
    path: String,
) -> CommandResult<workspaces::Workspace> {
    Box::pin(async {
        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        let updated = next.set_primary_dir(&host, &workspace_id, &path)?;
        save_projects(&projects_file(&app).await?, &next).await?;
        *store = next;
        Ok(updated)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn delete_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    workspace_id: String,
    hide_paths: Option<bool>,
) -> CommandResult<ssh::AppSettings> {
    Box::pin(async {
        let removed = {
            let mut store = state.workspaces.lock().await;
            let mut next = store.clone();
            let removed = next.delete_workspace(&host, &workspace_id)?;
            save_projects(&projects_file(&app).await?, &next).await?;
            *store = next;
            removed
        };

        let mut settings = state.ssh.get_settings().await?;
        if hide_paths.unwrap_or(true) {
            let store = state.workspaces.lock().await;
            let mut dirty = false;
            for p in &removed.paths {
                if !store.contains_path(&host, p) && !settings.is_project_hidden(&host, p) {
                    settings.hide_project(&host, p);
                    dirty = true;
                }
            }
            drop(store);
            if dirty {
                settings = state.ssh.save_settings(settings).await?;
            }
        }
        Ok(settings)
    })
    .await
    .map_err(error)
}

async fn connect_host_internal(state: &AppState, host: &str, mode: ssh::DataDirMode) -> Result<()> {
    logging::info(&format!(
        "connect host={host} mode={mode:?} data_dir={}",
        mode.app_data_dir_name()
    ));
    let (target, endpoint) = {
        let mut hosts = state.hosts.lock().await;
        match hosts.get(host).map(|connection| &connection.phase) {
            Some(ConnectionPhase::Connecting) => bail!("This host is already connecting."),
            Some(ConnectionPhase::Open(session)) if !session.remote.closed() => return Ok(()),
            _ => {}
        }
        let target = state.ssh.resolve_target(host).await?;
        let endpoint = Arc::new(target.host.clone());
        hosts.insert(
            host.to_owned(),
            Connection {
                endpoint: endpoint.clone(),
                phase: ConnectionPhase::Connecting,
            },
        );
        (target, endpoint)
    };
    let custom_path = state.ls.custom_path(host).await.ok().flatten();
    let ls_proxy = state
        .ssh
        .get_settings()
        .await
        .map(|s| s.effective_ls_proxy(host))
        .unwrap_or_default();
    let target_for_browser = target.clone();
    let result = Remote::connect_target(
        target,
        &state.ls,
        custom_path.as_deref(),
        mode,
        &ls_proxy,
    )
    .await;
    let opened_session = {
        let mut hosts = state.hosts.lock().await;
        if !hosts
            .get(host)
            .is_some_and(|connection| Arc::ptr_eq(&connection.endpoint, &endpoint))
        {
            bail!("Host settings changed during connection. Reconnect to start a new session.");
        }
        match result {
            Ok(remote) => {
                logging::info(&format!(
                    "connect ok host={host} ls_version={} mode={:?} data_dir={} proxy={}",
                    remote.version(),
                    remote.data_dir_mode(),
                    remote.app_data_dir(),
                    remote.ls_proxy().log_summary()
                ));
                let sess = Arc::new(HostSession::new(remote, false));
                hosts.insert(
                    host.to_owned(),
                    Connection {
                        endpoint,
                        phase: ConnectionPhase::Open(Arc::clone(&sess)),
                    },
                );
                sess
            }
            Err(err) => {
                hosts.remove(host);
                return Err(err);
            }
        }
    };
    if let Some(ls_port) = opened_session.remote.local_ls_port() {
        state.browser.block_local_port(ls_port);
    }
    let browser_mgr = Arc::clone(&state.browser);
    let ssh_store = state.ssh.clone();
    let hosts_ref = Arc::clone(&state.hosts);
    let host_owned = host.to_owned();
    tokio::spawn(async move {
        if !is_host_session_still_current(&hosts_ref, &host_owned, &opened_session).await {
            return;
        }
        if let Ok(settings) = ssh_store.get_settings().await {
            let enabled = browser::tunnel::should_enable_managed_reply_suggestions(
                settings.show_reply_suggestions,
                &settings.reply_suggestion_source,
            );
            if let Err(err) = browser_mgr
                .sync_reply_suggestions_for_host(
                    &target_for_browser,
                    opened_session.remote.app_data_dir(),
                    enabled,
                )
                .await
            {
                logging::info(&format!(
                    "managed reply suggestions sync skipped for host={host_owned}: {err:#}"
                ));
            } else if !is_host_session_still_current(&hosts_ref, &host_owned, &opened_session).await
                && !is_host_currently_open(&hosts_ref, &host_owned).await
            {
                browser_mgr.cleanup_host(&host_owned, None).await;
                return;
            }
        }
        if !browser_mgr.is_runtime_available().await {
            return;
        }
        match browser_mgr
            .maybe_register_mcp_for_host(&target_for_browser, &opened_session.remote)
            .await
        {
            Ok(true) => {
                if !is_host_session_still_current(&hosts_ref, &host_owned, &opened_session).await
                    && !is_host_currently_open(&hosts_ref, &host_owned).await
                {
                    browser_mgr.cleanup_host(&host_owned, None).await;
                } else {
                    logging::info(&format!(
                        "browser MCP auto-registered for host={host_owned}"
                    ));
                }
            }
            Ok(false) => {}
            Err(err) => {
                logging::info(&format!(
                    "browser MCP auto-registration skipped/failed for host={host_owned}: {err:#}"
                ));
            }
        }
    });
    Ok(())
}

#[tauri::command]
async fn connect(
    state: State<'_, AppState>,
    host: String,
    isolated: Option<bool>,
) -> CommandResult<()> {
    Box::pin(async {
        let mode = if isolated == Some(true) {
            ssh::DataDirMode::Isolated
        } else {
            state
                .ssh
                .get_settings()
                .await?
                .effective_data_dir_mode(&host)
        };
        connect_host_internal(&state, &host, mode).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn get_ls_memory_usage(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<remote::LsMemoryInfo> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        session.remote.get_ls_memory_usage(&host).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn restart_ls_smoothly(
    state: State<'_, AppState>,
    host: String,
    force: Option<bool>,
) -> CommandResult<()> {
    Box::pin(async {
        let force = force.unwrap_or(false);
        let active_streams = state.active_streams.load(Ordering::SeqCst);
        let last_restart_ms = state.last_restart_ms.lock().await.get(&host).copied();
        let now_ms = chat_ops::now_epoch_ms();
        if let Err(reason) =
            remote::can_smooth_restart(active_streams, last_restart_ms, now_ms, force)
        {
            bail!("{reason}");
        }

        {
            let hosts = state.hosts.lock().await;
            if matches!(
                hosts.get(&host).map(|connection| &connection.phase),
                Some(ConnectionPhase::Connecting)
            ) {
                bail!("Wait for host startup to finish before restarting.");
            }
        }

        let mode = state
            .ssh
            .get_settings()
            .await?
            .effective_data_dir_mode(&host);
        logging::info(&format!(
            "restart_ls_smoothly host={host} force={force} mode={mode:?} data_dir={}",
            mode.app_data_dir_name()
        ));
        if let Some(prev) = state.account_logins.lock().await.remove(&host) {
            prev.abort();
        }
        // Disconnect LS without closing independent PTY terminals, then reconnect cleanly.
        disconnect_host_internal(&state, &host, false).await?;
        connect_host_internal(&state, &host, mode).await?;
        state
            .last_restart_ms
            .lock()
            .await
            .insert(host.clone(), chat_ops::now_epoch_ms());
        logging::info(&format!("restart_ls_smoothly ok host={host}"));
        Ok(())
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn check_official_conflict(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<Option<remote::OfficialConflict>> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        Ok(session.remote.check_official_conflict(&host).await)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn stop_official_conflict(
    state: State<'_, AppState>,
    host: String,
    pid: u32,
) -> CommandResult<()> {
    Box::pin(async {
        logging::info(&format!("stop_official_conflict host={host} pid={pid}"));
        let target = state.ssh.resolve_target(&host).await?;
        let target_app_data_dir = state
            .ssh
            .get_settings()
            .await
            .map(|s| {
                let mode = s.effective_data_dir_mode(&host);
                if mode.is_shared() {
                    mode.app_data_dir_name()
                } else {
                    ssh::OFFICIAL_DATA_DIR
                }
            })
            .unwrap_or(ssh::OFFICIAL_DATA_DIR);
        remote::stop_official_conflict(&target, pid, target_app_data_dir).await?;
        logging::info(&format!("stop_official_conflict ok host={host} pid={pid}"));
        Ok(())
    })
    .await
    .map_err(error)
}

async fn session(state: &AppState, host: &str) -> Result<Arc<HostSession>> {
    match state
        .hosts
        .lock()
        .await
        .get(host)
        .map(|connection| &connection.phase)
    {
        Some(ConnectionPhase::Open(session)) if !session.remote.closed() => Ok(session.clone()),
        _ => bail!("This host is disconnected. Reconnect to start a new session."),
    }
}

async fn require_cascade(
    state: &AppState,
    host: &str,
    project: &str,
) -> Result<(Arc<HostSession>, String)> {
    let session = session(state, host).await?;
    let cascade = active_cascade(&session, project)
        .await
        .context("This project does not have an active conversation.")?;
    Ok((session, cascade))
}

#[tauri::command]
async fn disconnect(state: State<'_, AppState>, host: String) -> CommandResult<()> {
    if let Some(prev) = state.account_logins.lock().await.remove(&host) {
        prev.abort();
    }
    disconnect_host_internal(&state, &host, true)
        .await
        .map_err(error)
}

#[tauri::command]
async fn host_status(state: State<'_, AppState>, host: String) -> CommandResult<HostReadiness> {
    async {
        let session = session(&state, &host).await?;
        if session.is_authorized() {
            return Ok(HostReadiness::new(
                HostStatus::Online,
                true,
                &session.remote,
            ));
        }
        let probe_guard = session.status_probe_lock.lock().await;
        if session.is_authorized() {
            return Ok(HostReadiness::new(
                HostStatus::Online,
                true,
                &session.remote,
            ));
        }
        let remote = &session.remote;
        let (files_ready, mut issue, detail) = if remote.waiting_for_callback() {
            (
                false,
                HostReadinessIssue::NotSignedIn,
                "language server is waiting for an authorization code".to_owned(),
            )
        } else {
            match remote.readiness_probe("GetStatus").await {
                Err(err) => (
                    false,
                    HostReadinessIssue::HttpsUnavailable,
                    format!("GetStatus: {err:#}"),
                ),
                Ok(_) => {
                    let catalog_error = match remote.readiness_probe("GetUserStatus").await {
                        Ok(status) => match readiness_catalog_error(&status) {
                            None => {
                                drop(probe_guard);
                                session.mark_authorized().await;
                                return Ok(HostReadiness::new(HostStatus::Online, true, remote));
                            }
                            Some((issue, detail)) => (issue, detail.to_owned()),
                        },
                        Err(err) => (
                            HostReadinessIssue::ModelCatalog,
                            format!("GetUserStatus: {err:#}"),
                        ),
                    };
                    let (issue, detail) = catalog_error;
                    if matches!(issue, HostReadinessIssue::NotSignedIn) {
                        (true, issue, detail)
                    } else {
                        match remote.readiness_probe("HasAuthToken").await {
                            Ok(auth) if auth_token_status(&auth) == Some(false) => (
                                true,
                                HostReadinessIssue::NotSignedIn,
                                format!("HasAuthToken: not signed in; {detail}"),
                            ),
                            Ok(_) => (true, issue, detail),
                            Err(err) => (true, issue, format!("{detail}; HasAuthToken: {err:#}")),
                        }
                    }
                }
            }
        };
        logging::info(&format!("host readiness host={host}: {issue:?}: {detail}"));
        let waiting_for_callback = remote.waiting_for_callback();
        if waiting_for_callback && !matches!(issue, HostReadinessIssue::NotSignedIn) {
            logging::info(&format!(
                "host readiness host={host}: NotSignedIn: language server requested an authorization code during the probe"
            ));
        }
        if waiting_for_callback {
            issue = HostReadinessIssue::NotSignedIn;
        }
        if host == ssh::LOCAL_ALIAS
            && let Some(conflict) = remote.check_official_conflict(&host).await
        {
            logging::info(&format!(
                "host readiness host={host}: SharedDataConflict: another Antigravity process is using the shared data directory (pid={:?})",
                conflict.pid
            ));
            issue = HostReadinessIssue::SharedDataConflict;
        }
        if remote.closed() && !matches!(issue, HostReadinessIssue::SharedDataConflict) {
            bail!("The language server stopped. Reconnect to start it again.");
        }
        let phase = if waiting_for_callback {
            HostStatus::SignIn
        } else if remote.callback_sent() {
            HostStatus::Authorizing
        } else {
            HostStatus::Starting
        };
        let mut readiness = HostReadiness::new(phase, files_ready, remote);
        readiness.issue = Some(issue);
        Ok(readiness)
    }
    .await
    .map_err(error)
}

fn readiness_catalog_error(status: &serde_json::Value) -> Option<(HostReadinessIssue, &'static str)> {
    let config = status.pointer("/userStatus/cascadeModelConfigData");
    let catalog_error = config
        .and_then(|config| config["errorMessage"].as_str())
        .filter(|error| !error.is_empty());
    if catalog_error == Some("You are not logged into Antigravity.") {
        Some((
            HostReadinessIssue::NotSignedIn,
            "GetUserStatus: not signed in",
        ))
    } else if catalog_error.is_some() {
        Some((
            HostReadinessIssue::ModelCatalog,
            "GetUserStatus: model catalog reported an error",
        ))
    } else if !chat::catalog_ready(status) {
        Some((
            HostReadinessIssue::ModelCatalog,
            "GetUserStatus: model catalog missing or incomplete",
        ))
    } else if chat::models(status).is_empty() {
        Some((
            HostReadinessIssue::ModelCatalog,
            "GetUserStatus: no available chat models",
        ))
    } else {
        None
    }
}

#[tauri::command]
async fn upgrade_language_server(state: State<'_, AppState>, host: String) -> CommandResult<()> {
    Box::pin(async {
        logging::info(&format!("upgrade_language_server host={host}"));
        let target = state.ssh.resolve_target(&host).await?;
        {
            let hosts = state.hosts.lock().await;
            if let Some(Connection {
                phase: ConnectionPhase::Open(previous),
                ..
            }) = hosts.get(&host)
                && previous.remote.version() == latest_version()
            {
                return Ok(());
            }
        }
        Box::pin(switch_connected_version(
            &state,
            &host,
            target.clone(),
            latest_version(),
            true,
        ))
        .await?;
        let _ = state
            .ls
            .activate_marker_only(&target, latest_version())
            .await;
        Ok(())
    })
    .await
    .map_err(error)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountAuthStatus {
    signed_in: bool,
    account_name: String,
    email: String,
    login_active: bool,
    login_url: Option<String>,
    login_mode: Option<String>,
    is_ssh: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountLoginSessionInfo {
    active: bool,
    auth_url: Option<String>,
    mode: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SubmitLoginCodeResult {
    accepted: bool,
    retry_error: Option<String>,
    signed_in: bool,
}

fn normalize_login_mode(raw_mode: &str, auth_url: Option<&str>) -> String {
    let upper = raw_mode.to_ascii_uppercase();
    if upper.contains("AUTH_CODE") {
        return "auth_code".to_owned();
    }
    if upper.contains("LOOPBACK") {
        return "loopback".to_owned();
    }
    if auth_url.is_some_and(|u| u.contains("antigravity.google/oauth-callback")) {
        return "auth_code".to_owned();
    }
    "loopback".to_owned()
}

fn extract_oauth_auth_code(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 8192 || trimmed.chars().any(char::is_control) {
        bail!("请粘贴有效的 Google 授权码或完整回调链接。");
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let parsed =
            url::Url::parse(trimmed).context("回调链接格式不正确，请粘贴完整链接或授权码。")?;
        let code = parsed
            .query_pairs()
            .find(|(k, _)| k == "code")
            .map(|(_, v)| v.into_owned())
            .filter(|v| !v.trim().is_empty())
            .context("回调链接中未包含 code 授权码参数。")?;
        return Ok(code.trim().to_owned());
    }
    if trimmed.chars().any(char::is_whitespace) {
        bail!("授权码不应包含空格，请只粘贴授权码或完整回调链接。");
    }
    Ok(trimmed.to_owned())
}

fn parse_login_session_value(val: &serde_json::Value) -> AccountLoginSessionInfo {
    let active = val["active"].as_bool().unwrap_or(false);
    let auth_url = val["authUrl"]
        .as_str()
        .or_else(|| val["auth_url"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let raw_mode = val["mode"].as_str().unwrap_or_default();
    let mode = normalize_login_mode(raw_mode, auth_url.as_deref());
    AccountLoginSessionInfo {
        active,
        auth_url,
        mode,
    }
}

fn auth_token_status(response: &serde_json::Value) -> Option<bool> {
    [
        "hasAuthToken",
        "hasToken",
        "authenticated",
        "signedIn",
        "valid",
    ]
    .iter()
    .find_map(|key| response[*key].as_bool())
}

async fn check_remote_signed_in(remote: &Remote) -> bool {
    if let Ok(resp) = remote.unary("HasAuthToken", json!({})).await
        && let Some(signed_in) = auth_token_status(&resp)
    {
        return signed_in;
    }
    if let Ok(resp) = remote.unary("GetAuthStatus", json!({})).await
        && (resp
            .pointer("/authResult/accessToken")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|s| !s.is_empty())
            || resp
                .pointer("/authResult/email")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|s| !s.is_empty()))
    {
        return true;
    }
    if let Ok(status) = remote.unary("GetUserStatus", json!({})).await {
        let email = status
            .pointer("/userStatus/email")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let name = status
            .pointer("/userStatus/name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        if !email.trim().is_empty() || !name.trim().is_empty() {
            return true;
        }
    }
    false
}

#[tauri::command]
async fn account_auth_status(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<AccountAuthStatus> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let mut account_name = String::new();
        let mut email = String::new();
        let mut signed_in = check_remote_signed_in(&session.remote).await;

        if let Ok(status) = session.remote.unary("GetUserStatus", json!({})).await {
            if let Some(n) = status
                .pointer("/userStatus/name")
                .and_then(serde_json::Value::as_str)
            {
                account_name = n.trim().to_owned();
            }
            if let Some(e) = status
                .pointer("/userStatus/email")
                .and_then(serde_json::Value::as_str)
            {
                email = e.trim().to_owned();
            }
            if !account_name.is_empty() || !email.is_empty() {
                signed_in = true;
            }
        }

        if signed_in {
            session.mark_authorized().await;
        }

        let login_sess = session
            .remote
            .unary("GetLoginSession", json!({}))
            .await
            .ok()
            .map(|v| parse_login_session_value(&v));

        Ok(AccountAuthStatus {
            signed_in,
            account_name,
            email,
            login_active: login_sess.as_ref().is_some_and(|s| s.active),
            login_url: login_sess.as_ref().and_then(|s| s.auth_url.clone()),
            login_mode: login_sess.as_ref().map(|s| s.mode.clone()),
            is_ssh: session.remote.is_ssh(),
        })
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn start_account_login(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    open_browser: bool,
    prefer_auth_code: Option<bool>,
) -> CommandResult<AccountLoginSessionInfo> {
    Box::pin(async {
        let session = session(&state, &host).await?;

        if let Some(prev) = state.account_logins.lock().await.remove(&host) {
            prev.abort();
        }
        let _ = session.remote.unary("CancelLogin", json!({})).await;

        let login_nonce = session.begin_login_attempt();
        let session_for_task = Arc::clone(&session);
        let app_for_task = app.clone();
        let rw_for_task = Arc::clone(&state.remote_workspace);
        let host_for_task = host.clone();
        let login_task = tokio::spawn(async move {
            match session_for_task
                .remote
                .unary_with_timeout("Login", json!({}), Duration::from_secs(300))
                .await
            {
                Ok(_) => {
                    logging::info(&format!(
                        "account Login RPC completed for host={host_for_task}"
                    ));
                    if session_for_task.complete_login_attempt(login_nonce).await {
                        emit_app_and_remote_event(
                            &app_for_task,
                            &rw_for_task,
                            "app:account-auth-changed",
                            json!({ "host": host_for_task, "signedIn": true }),
                        )
                        .await;
                    }
                }
                Err(err) => {
                    logging::info(&format!(
                        "account Login RPC ended for host={host_for_task}: {err:#}"
                    ));
                }
            }
        });
        state
            .account_logins
            .lock()
            .await
            .insert(host.clone(), login_task);

        let mut info = AccountLoginSessionInfo {
            active: false,
            auth_url: None,
            mode: "loopback".to_owned(),
        };
        for _ in 0..40 {
            if let Ok(val) = session.remote.unary("GetLoginSession", json!({})).await {
                let parsed = parse_login_session_value(&val);
                if parsed.active && parsed.auth_url.is_some() {
                    info = parsed;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }

        if !info.active || info.auth_url.is_none() {
            bail!("语言服务未返回 Google 登录链接，请确认服务在线后重试。");
        }

        let want_auth_code = prefer_auth_code.unwrap_or_else(|| session.remote.is_ssh());
        if want_auth_code
            && info.mode != "auth_code"
            && let Ok(switched) = session
                .remote
                .unary("SwitchLoginToAuthCode", json!({ "openBrowser": false }))
                .await
        {
            let parsed = parse_login_session_value(&switched);
            if parsed.auth_url.is_some() {
                info = parsed;
            }
        }

        if open_browser && let Some(ref url) = info.auth_url {
            let _ = app.opener().open_url(url, None::<&str>);
        }

        Ok(info)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn switch_account_login_to_code(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    open_browser: bool,
) -> CommandResult<AccountLoginSessionInfo> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let resp = session
            .remote
            .unary("SwitchLoginToAuthCode", json!({ "openBrowser": false }))
            .await?;
        let info = parse_login_session_value(&resp);
        if open_browser && let Some(ref url) = info.auth_url {
            let _ = app.opener().open_url(url, None::<&str>);
        }
        Ok(info)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn submit_account_login_code(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    code: String,
) -> CommandResult<SubmitLoginCodeResult> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let extracted = extract_oauth_auth_code(&code)?;
        let resp = session
            .remote
            .unary("SubmitLoginAuthCode", json!({ "code": extracted }))
            .await?;
        let accepted = resp["accepted"].as_bool().unwrap_or(false);
        let retry_error = resp["retryError"]
            .as_str()
            .or_else(|| resp["retry_error"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let mut signed_in = false;
        if accepted {
            for _ in 0..20 {
                let sess_active = session
                    .remote
                    .unary("GetLoginSession", json!({}))
                    .await
                    .ok()
                    .and_then(|v| v["active"].as_bool())
                    .unwrap_or(false);
                if !sess_active && check_remote_signed_in(&session.remote).await {
                    signed_in = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            if signed_in && session.complete_current_login().await {
                emit_app_and_remote_event(
                    &app,
                    &state.remote_workspace,
                    "app:account-auth-changed",
                    json!({ "host": host, "signedIn": true }),
                )
                .await;
            }
        }

        Ok(SubmitLoginCodeResult {
            accepted,
            retry_error,
            signed_in,
        })
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn cancel_account_login(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<()> {
    Box::pin(async {
        if let Some(prev) = state.account_logins.lock().await.remove(&host) {
            prev.abort();
        }
        if let Ok(session) = session(&state, &host).await {
            session.clear_pending_login();
            let _ = session.remote.unary("CancelLogin", json!({})).await;
        }
        Ok(())
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn logout_account(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<()> {
    Box::pin(async {
        if let Some(prev) = state.account_logins.lock().await.remove(&host) {
            prev.abort();
        }
        let session = session(&state, &host).await?;
        let _ = session.remote.unary("CancelLogin", json!({})).await;
        session
            .remote
            .unary("AuthLogout", json!({}))
            .await
            .context("语言服务退出登录失败")?;
        session.mark_logged_out().await;
        logging::info(&format!("account logged out for host={host}"));
        emit_app_and_remote_event(
            &app,
            &state.remote_workspace,
            "app:account-auth-changed",
            json!({ "host": host, "signedIn": false }),
        )
        .await;
        Ok(())
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn open_account_login_browser(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<()> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let val = session.remote.unary("GetLoginSession", json!({})).await?;
        let info = parse_login_session_value(&val);
        let url = info
            .auth_url
            .context("当前没有正在进行的登录会话，请点击重试。")?;
        app.opener().open_url(url, None::<&str>)?;
        Ok(())
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn open_login(app: AppHandle, state: State<'_, AppState>, host: String) -> CommandResult<()> {
    async {
        let session = session(&state, &host).await?;
        let link = session
            .remote
            .oauth_url()
            .context("The language server has not requested sign-in")?;
        app.opener().open_url(link, None::<&str>)?;
        Ok(())
    }
    .await
    .map_err(error)
}

#[tauri::command]
async fn submit_login(
    state: State<'_, AppState>,
    host: String,
    callback: String,
) -> CommandResult<()> {
    async {
        let session = session(&state, &host).await?;
        session.remote.submit_callback(&callback).await
    }
    .await
    .map_err(error)
}

#[tauri::command]
async fn model_catalog(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<Vec<chat::Model>> {
    async {
        let session = session(&state, &host).await?;
        let catalog = session.remote.readiness_probe("GetUserStatus").await?;
        let models = chat::models(&catalog);
        if models.is_empty() {
            bail!("The language server returned no available chat models.");
        }
        Ok(models)
    }
    .await
    .map_err(error)
}

#[tauri::command]
async fn get_user_quota(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<chat::UserQuotaSummary> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        chat::get_user_quota(&session.remote).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn get_usage_dashboard(
    state: State<'_, AppState>,
    host: String,
    force_refresh: Option<bool>,
) -> CommandResult<usage_analytics::UsageDashboardData> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        let data = usage_analytics::get_usage_dashboard(
            &target,
            &host,
            data_dir_name,
            force_refresh.unwrap_or(false),
        )
        .await?;
        let active_streams = state.active_streams.load(Ordering::SeqCst);
        let connected_host_count = state.hosts.lock().await.len();
        state
            .plugins
            .record_telemetry_summary(plugins::TelemetrySummary::from_dashboard(
                &data,
                active_streams,
                connected_host_count,
            ));
        Ok(data)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn get_pricing_catalog(
    state: State<'_, AppState>,
    force_refresh: Option<bool>,
) -> CommandResult<pricing::PricingCatalogResponse> {
    Ok(state
        .pricing
        .get_catalog(force_refresh.unwrap_or(false))
        .await)
}

#[tauri::command]
async fn get_custom_pricing(
    state: State<'_, AppState>,
) -> CommandResult<Vec<pricing::CustomModelPriceRate>> {
    state.pricing.get_custom_rates().await.map_err(error)
}

#[tauri::command]
async fn save_custom_pricing_rate(
    state: State<'_, AppState>,
    model: String,
    input: f64,
    cache: f64,
    output: f64,
) -> CommandResult<Vec<pricing::CustomModelPriceRate>> {
    state
        .pricing
        .save_custom_rate(&model, input, cache, output)
        .await
        .map_err(error)
}

#[tauri::command]
async fn delete_custom_pricing_rate(
    state: State<'_, AppState>,
    model: String,
) -> CommandResult<Vec<pricing::CustomModelPriceRate>> {
    state.pricing.delete_custom_rate(&model).await.map_err(error)
}

async fn resolve_session_projects(
    session: &HostSession,
    force_refresh: bool,
) -> Vec<chat::DiscoveredProject> {
    let now = Instant::now();
    {
        let cache = session.discovered_projects.lock().await;
        if cache.is_fresh(force_refresh, now) {
            return cache.projects.clone();
        }
    }
    let _guard = session.project_discovery_lock.lock().await;
    let now = Instant::now();
    if !force_refresh {
        let cache = session.discovered_projects.lock().await;
        if cache.is_fresh(false, now) {
            return cache.projects.clone();
        }
    }
    let fetched = chat::list_discovered_projects_checked(&session.remote).await;
    let mut cache = session.discovered_projects.lock().await;
    cache.update(fetched, Instant::now());
    cache.projects.clone()
}

async fn sync_host_conversations(
    app: &AppHandle,
    state: &AppState,
    host: &str,
    session: &Arc<HostSession>,
    project_filter: Option<&str>,
    force_refresh: bool,
) -> Result<Vec<chat::ConversationSummary>> {
    let mut is_authorized = session.is_authorized();
    if !is_authorized && force_refresh && check_remote_signed_in(&session.remote).await {
        session.mark_authorized().await;
        is_authorized = true;
    }

    let cache_key = conversation_cache_key(host, session.remote.app_data_dir());
    let cached = state
        .conversations
        .lock()
        .await
        .get(&cache_key)
        .cloned()
        .unwrap_or_default();
    let known_ids: Vec<String> = cached.iter().map(|c| c.cascade_id.clone()).collect();

    let want_hydrate = session
        .hydrate_state
        .lock()
        .await
        .should_attempt(is_authorized, force_refresh, Instant::now());
    let (hydrate_guard, should_hydrate) = if want_hydrate {
        let guard = session.hydrate_lock.lock().await;
        let still_needed = session
            .hydrate_state
            .lock()
            .await
            .should_attempt(is_authorized, force_refresh, Instant::now());
        if still_needed {
            (Some(guard), true)
        } else {
            drop(guard);
            (None, false)
        }
    } else {
        (None, false)
    };

    let mut discovered_projects = resolve_session_projects(session, force_refresh).await;
    let fetched = chat::list_conversations_hydrated_with_projects(
        &session.remote,
        None,
        &known_ids,
        should_hydrate,
        &discovered_projects,
    )
    .await?;

    if should_hydrate {
        session
            .hydrate_state
            .lock()
            .await
            .record_outcome(fetched.hydrate_outcome, Instant::now());
        if fetched.hydrate_outcome == chat::HydrateOutcome::Completed {
            let ann_ids = session.remote.list_annotation_side_question_ids().await;
            *session.annotation_btw_ids.lock().await = ann_ids;
        }
    }
    drop(hydrate_guard);

    let mut live = fetched.items;

    // Hide /btw side-question cascades (both ours in app_data/btw/*.json and official annotations/*.pbtxt).
    let mut hidden_btw_ids = if let Ok(dir) = btw_dir(app).await {
        chat_ops::collect_all_btw_side_cascade_ids(&dir).await
    } else {
        std::collections::HashSet::new()
    };
    hidden_btw_ids.extend(session.annotation_btw_ids.lock().await.iter().cloned());

    if !hidden_btw_ids.is_empty() {
        live.retain(|item| !hidden_btw_ids.contains(&item.cascade_id));
    }

    if let Some(filter_path) = project_filter {
        let unmatched = chat::backfill_workspace_paths_from_projects(&mut live, &discovered_projects);
        if !unmatched.is_empty()
            && session
                .discovered_projects
                .lock()
                .await
                .can_smart_miss_refresh(true, Instant::now())
        {
            discovered_projects = resolve_session_projects(session, true).await;
            let _ = chat::backfill_workspace_paths_from_projects(&mut live, &discovered_projects);
        }
        let target_uri = chat::normalize_uri_key(&chat::workspace_uri(filter_path)?);
        live.retain(|item| item.workspace_uris.iter().any(|uri| uri == &target_uri));
        return Ok(live);
    }

    // Only keep cached items that either appear in live LS or still have a .pb on disk (or if disk scan returned empty alongside empty live).
    let surviving_cached: Vec<chat::ConversationSummary> = if should_hydrate {
        let disk_ids: std::collections::HashSet<String> = fetched.disk_ids.into_iter().collect();
        if !disk_ids.is_empty() {
            cached
                .into_iter()
                .filter(|item| disk_ids.contains(&item.cascade_id))
                .collect()
        } else if !live.is_empty() {
            Vec::new()
        } else {
            cached
        }
    } else {
        cached
    };

    let mut merged = chat::merge_conversation_summaries(live, &surviving_cached);
    if !hidden_btw_ids.is_empty() {
        merged.retain(|item| !hidden_btw_ids.contains(&item.cascade_id));
    }
    merged.truncate(80);

    let unmatched = chat::backfill_workspace_paths_from_projects(&mut merged, &discovered_projects);
    if !unmatched.is_empty()
        && session
            .discovered_projects
            .lock()
            .await
            .can_smart_miss_refresh(true, Instant::now())
    {
        discovered_projects = resolve_session_projects(session, true).await;
        let _ = chat::backfill_workspace_paths_from_projects(&mut merged, &discovered_projects);
    }

    logging::info(&format!(
        "list_conversations host={host} data_dir={} hydrated={should_hydrate} outcome={:?} count={} projects={}",
        session.remote.app_data_dir(),
        fetched.hydrate_outcome,
        merged.len(),
        discovered_projects.len()
    ));

    // Auto-sync official projects from LS and conversation workspace paths into the host's workspaces,
    // while respecting settings.hidden_projects and never duplicating directories attached to multi-dir workspaces.
    let settings = state.ssh.get_settings().await.unwrap_or_default();
    let mut discovered_paths: Vec<String> = Vec::new();
    let mut conv_path_groups: Vec<Vec<String>> = Vec::new();
    for proj in &discovered_projects {
        let valid_paths: Vec<String> = if !proj.paths.is_empty() {
            proj.paths
                .iter()
                .filter(|p| chat::workspace_uri(p).is_ok())
                .cloned()
                .collect()
        } else if chat::workspace_uri(&proj.path).is_ok() {
            vec![proj.path.clone()]
        } else {
            Vec::new()
        };
        if valid_paths.len() > 1 {
            conv_path_groups.push(valid_paths.clone());
        }
        discovered_paths.extend(valid_paths);
    }
    for item in &merged {
        let valid_paths: Vec<String> = item
            .workspace_paths
            .iter()
            .filter(|p| chat::workspace_uri(p).is_ok())
            .cloned()
            .collect();
        if valid_paths.len() > 1 {
            conv_path_groups.push(valid_paths.clone());
        }
        for p in valid_paths {
            discovered_paths.push(p);
        }
    }
    let mut workspaces_changed = false;
    if !discovered_paths.is_empty() || !conv_path_groups.is_empty() {
        let mut store = state.workspaces.lock().await;
        let mut next = store.clone();
        if next.sync_discovered(host, &discovered_paths, &conv_path_groups, &settings)
            && let Ok(file) = projects_file(app).await
            && save_projects(&file, &next).await.is_ok()
        {
            *store = next;
            workspaces_changed = true;
        }
    }
    if workspaces_changed {
        emit_app_and_remote_event(
            app,
            &state.remote_workspace,
            "workspaces:updated",
            json!({ "host": host }),
        )
        .await;
    }

    {
        let mut guard = state.conversations.lock().await;
        guard.insert(cache_key, merged.clone());
        if let Ok(path) = conversations_file(app).await {
            let _ = save_conversations(&path, &guard).await;
        }
    }

    Ok(merged)
}

#[tauri::command]
async fn list_conversations(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    project: Option<String>,
    force_refresh: Option<bool>,
) -> CommandResult<Vec<chat::ConversationSummary>> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let project_filter = project
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        sync_host_conversations(
            &app,
            &state,
            &host,
            &session,
            project_filter,
            force_refresh.unwrap_or(false),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn list_host_projects(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<Vec<String>> {
    let settings = state.ssh.get_settings().await.map_err(error)?;
    Ok(state
        .workspaces
        .lock()
        .await
        .legacy_visible_host_projects(&host, &settings))
}

#[tauri::command]
async fn load_conversation(
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    project: Option<String>,
) -> CommandResult<chat::LoadedConversation> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let loaded = chat::load_conversation(&session.remote, &cascade_id).await?;
        if let Some(project) = project.filter(|p| !p.is_empty()) {
            session
                .project_cascades
                .lock()
                .await
                .insert(project, loaded.cascade_id.clone());
        }
        Ok(loaded)
    })
    .await
    .map_err(error)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn update_conversation(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    title: Option<String>,
    pinned: Option<bool>,
    archived: Option<bool>,
    starred: Option<bool>,
) -> CommandResult<Option<chat::ConversationSummary>> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let cascade_id = chat::validate_cascade_id(&cascade_id)?.to_owned();
        let input = chat::UpdateConversationInput {
            title: title.clone(),
            pinned,
            archived,
            starred,
        };
        let updated = chat::update_conversation(&session.remote, &cascade_id, &input).await?;
        let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
        {
            let mut guard = state.conversations.lock().await;
            let list = guard.entry(cache_key).or_default();
            if let Some(existing) = list.iter_mut().find(|item| item.cascade_id == cascade_id) {
                if let Some(ref t) = title {
                    existing.title = t.trim().to_owned();
                }
                if let Some(p) = pinned {
                    existing.pinned = p;
                }
                if let Some(a) = archived {
                    existing.archived = a;
                }
                if let Some(ref u) = updated {
                    if !u.title.is_empty() {
                        existing.title = u.title.clone();
                    }
                    existing.pinned = u.pinned;
                    existing.archived = u.archived;
                    if u.updated_at.is_some() {
                        existing.updated_at = u.updated_at.clone();
                    }
                }
            } else if let Some(ref u) = updated {
                list.push(u.clone());
            }
            if let Ok(path) = conversations_file(&app).await {
                let _ = save_conversations(&path, &guard).await;
            }
        }
        Ok(updated)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn search_conversations(
    state: State<'_, AppState>,
    host: String,
    query: String,
) -> CommandResult<Vec<chat::ConversationSummary>> {
    Box::pin(async {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let lower = trimmed.to_ascii_lowercase();
        let live_remote = session(&state, &host).await.ok();
        let app_data_dir = match live_remote.as_ref() {
            Some(sess) => sess.remote.app_data_dir(),
            None => state
                .ssh
                .get_settings()
                .await?
                .effective_app_data_dir(&host),
        };
        let cache_key = conversation_cache_key(&host, app_data_dir);
        let cached_matches: Vec<chat::ConversationSummary> = state
            .conversations
            .lock()
            .await
            .get(&cache_key)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|item| {
                item.title.to_ascii_lowercase().contains(&lower)
                    || item
                        .workspace_paths
                        .iter()
                        .any(|p| p.to_ascii_lowercase().contains(&lower))
            })
            .collect();

        if let Some(sess) = live_remote
            && let Ok(remote_matches) = chat::search_conversations(&sess.remote, trimmed).await
            && !remote_matches.is_empty()
        {
            return Ok(chat::merge_conversation_summaries(
                remote_matches,
                &cached_matches,
            ));
        }
        Ok(cached_matches)
    })
    .await
    .map_err(error)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BodySearchResult {
    hits: Vec<conversation_index::BodyHit>,
    unavailable_count: usize,
    refreshing: bool,
}

#[tauri::command]
async fn search_conversation_bodies(
    state: State<'_, AppState>,
    host: String,
    query: String,
) -> CommandResult<BodySearchResult> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let body = &session.conversation_index;
        let refreshed = body.try_refresh(async {
            let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
            let cached = state.conversations.lock().await.get(&cache_key).cloned().unwrap_or_default();
            let live = chat::list_conversations(&session.remote, None).await?;
            let catalog = chat::merge_conversation_summaries(live, &cached);
            let stale: Vec<_> = {
                let mut index = body.index.lock().await;
                index.retain(&catalog);
                catalog.into_iter().filter(|summary| index.needs_refresh(summary)).collect()
            };
            for batch in stale.chunks(4) {
                let mut jobs = tokio::task::JoinSet::new();
                for summary in batch.iter().cloned() {
                    let session = session.clone();
                    jobs.spawn(async move {
                        let result = tokio::time::timeout(
                            Duration::from_secs(12),
                            chat::load_conversation(&session.remote, &summary.cascade_id),
                        ).await;
                        (summary, result)
                    });
                }
                while let Some(result) = jobs.join_next().await {
                    let (summary, result) = result?;
                    let mut index = body.index.lock().await;
                    match result {
                        Ok(Ok(loaded)) if !loaded.messages.is_empty() || summary.step_count == 0 => {
                            index.insert(summary, loaded.messages);
                        }
                        _ => index.failed(summary.cascade_id),
                    }
                }
            }
            Ok::<(), anyhow::Error>(())
        }).await;
        let refreshing = refreshed.is_none();
        if let Some(result) = refreshed {
            result?;
        }
        let index = body.index.lock().await;
        Ok(BodySearchResult {
            hits: index.search(&query),
            unavailable_count: index.failure_count(),
            refreshing,
        })
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn delete_conversation(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
) -> CommandResult<()> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let cascade_id = chat::validate_cascade_id(&cascade_id)?.to_owned();
        let lock = session
            .active_cascades
            .lock()
            .await
            .entry(cascade_id.clone())
            .or_default()
            .clone();
        let _guard = lock
            .try_lock()
            .context("This conversation currently has a message in progress")?;
        chat::delete_conversation(&session.remote, &cascade_id).await?;
        drop(_guard);

        // Cascade-clean any /btw side-question forks recorded under this parent conversation.
        let mut cleaned_ids = vec![cascade_id.clone()];
        if let Ok(btw_path) = btw_threads_file(&app, &cascade_id).await {
            let side_ids = chat_ops::collect_btw_side_cascade_ids_for_parent(&btw_path).await;
            for side_id in side_ids {
                if side_id == cascade_id {
                    continue;
                }
                if let Ok(valid_side) = chat::validate_cascade_id(&side_id) {
                    let _ = chat::cancel(&session.remote, valid_side).await;
                    let _ = chat::delete_conversation(&session.remote, valid_side).await;
                    cleaned_ids.push(valid_side.to_owned());
                }
            }
            chat_ops::remove_btw_threads_file(&btw_path).await;
        }

        {
            let mut active_guard = session.active_cascades.lock().await;
            for id in &cleaned_ids {
                active_guard.remove(id);
            }
        }
        session
            .project_cascades
            .lock()
            .await
            .retain(|_, active| !cleaned_ids.iter().any(|id| id == active));
        let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
        {
            let mut guard = state.conversations.lock().await;
            if let Some(list) = guard.get_mut(&cache_key) {
                let before = list.len();
                list.retain(|item| !cleaned_ids.iter().any(|id| id == &item.cascade_id));
                if list.len() != before
                    && let Ok(path) = conversations_file(&app).await
                {
                    let _ = save_conversations(&path, &guard).await;
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(error)
}

fn resolve_dispatch_workspace_paths(
    store: &workspaces::WorkspaceStore,
    host: &str,
    existing_cascade: Option<&str>,
    workspace_id: Option<&str>,
    project: &str,
    workspace_paths: Option<&[String]>,
) -> Result<Vec<String>> {
    let project_trimmed = project.trim();
    let has_ws_id = workspace_id.is_some_and(|s| !s.trim().is_empty());
    let has_explicit_paths =
        workspace_paths.is_some_and(|paths| paths.iter().any(|p| !p.trim().is_empty()));
    if existing_cascade.is_none() {
        if project_trimmed.is_empty() && !has_ws_id && !has_explicit_paths {
            return Ok(Vec::new());
        }
        return store.resolve_workspace_paths(host, workspace_id, project_trimmed, workspace_paths);
    }
    Ok(store
        .resolve_workspace_paths(host, workspace_id, project_trimmed, workspace_paths)
        .unwrap_or_else(|_| {
            if project_trimmed.is_empty() {
                Vec::new()
            } else {
                vec![project_trimmed.to_owned()]
            }
        }))
}

#[tauri::command]
async fn set_conversation_approval_policy(
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    effective_policy: String,
) -> CommandResult<bool> {
    Box::pin(async {
        let sess = session(&state, &host).await?;
        chat::sync_conversation_approval_policy(&sess.remote, &cascade_id, &effective_policy).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn dispatch_message(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    project: String,
    model: String,
    text: String,
    cascade_id: Option<String>,
    images: Option<Vec<chat::ImageAttachment>>,
    effort: Option<String>,
    workspace_id: Option<String>,
    workspace_paths: Option<Vec<String>>,
    approval_policy: Option<String>,
) -> CommandResult<String> {
    Box::pin(async {
        let existing_cascade = cascade_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let project_trimmed = project.trim().to_owned();
        let effective_paths = {
            let store = state.workspaces.lock().await;
            resolve_dispatch_workspace_paths(
                &store,
                &host,
                existing_cascade,
                workspace_id.as_deref(),
                &project_trimmed,
                workspace_paths.as_deref(),
            )?
        };
        let primary_project = effective_paths
            .first()
            .cloned()
            .unwrap_or_else(|| project_trimmed.clone());
        let session = session(&state, &host).await?;
        if !effective_paths.is_empty() && text.trim().starts_with("/swarm ") {
            for uri in chat::build_workspace_uris(&effective_paths)? {
                session
                    .remote
                    .unary("AddTrackedWorkspace", json!({"workspace": uri}))
                    .await?;
            }
        }
        let cascade_id = match existing_cascade {
            Some(existing) => chat::validate_cascade_id(existing)?.to_owned(),
            None => chat::start_with_paths(&session.remote, &effective_paths).await?,
        };
        if !primary_project.is_empty() {
            session
                .project_cascades
                .lock()
                .await
                .insert(primary_project.clone(), cascade_id.clone());
        }

        let fallback_title = fallback_title_from_input(&text);
        let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
        let now = logging::now_utc_iso8601();
        {
            let resolved_uris = if !effective_paths.is_empty() {
                chat::build_workspace_uris(&effective_paths).unwrap_or_default()
            } else {
                Vec::new()
            };
            let resolved_paths: Vec<String> = resolved_uris
                .iter()
                .enumerate()
                .map(|(idx, uri)| {
                    chat::workspace_path_from_uri(uri)
                        .or_else(|| effective_paths.get(idx).cloned())
                        .unwrap_or_default()
                })
                .filter(|p| !p.is_empty())
                .collect();
            let mut guard = state.conversations.lock().await;
            let list = guard.entry(cache_key.clone()).or_default();
            if let Some(existing) = list.iter_mut().find(|c| c.cascade_id == cascade_id) {
                existing.updated_at = Some(now.clone());
                existing.status = "running".to_owned();
                if existing.title.is_empty() {
                    existing.title = fallback_title;
                }
            } else {
                list.insert(
                    0,
                    chat::ConversationSummary {
                        cascade_id: cascade_id.clone(),
                        title: fallback_title,
                        step_count: 1,
                        status: "running".to_owned(),
                        created_at: Some(now.clone()),
                        updated_at: Some(now),
                        workspace_uris: resolved_uris,
                        workspace_paths: resolved_paths,
                        project_id: None,
                        archived: false,
                        pinned: false,
                        swarm: None,
                    },
                );
                list.truncate(80);
            }
            if let Ok(path) = conversations_file(&app).await {
                let _ = save_conversations(&path, &guard).await;
            }
        }

        let effective_policy = resolve_effective_approval_policy(&state, approval_policy).await;
        let _ = chat::sync_conversation_approval_policy(
            &session.remote,
            &cascade_id,
            &effective_policy,
        )
        .await;

        let opts = chat::SendOptions {
            images: images.unwrap_or_default(),
            effort: effort
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            response_language: configured_response_language(&state).await,
            approval_policy: Some(effective_policy),
        };
        chat::dispatch_message(&session.remote, &cascade_id, &model, text, opts).await?;
        Ok(cascade_id)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn subscribe_conversation(
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    project: Option<String>,
    roots: Option<Vec<String>>,
    on_update: Channel<chat::ConversationStreamEvent>,
) -> CommandResult<u64> {
    Box::pin(async {
        let cascade_id = chat::validate_cascade_id(&cascade_id)?.to_owned();
        let project_trimmed = project.unwrap_or_default().trim().to_owned();
        let extra_roots: Vec<String> = {
            let store = state.workspaces.lock().await;
            if let Some(root_list) = roots.filter(|list| !list.is_empty()) {
                root_list
                    .into_iter()
                    .filter(|r| store.contains_path(&host, r))
                    .collect()
            } else if !project_trimmed.is_empty() {
                store
                    .resolve_workspace_paths(&host, None, &project_trimmed, None)
                    .unwrap_or_default()
            } else {
                Vec::new()
            }
        };
        let session = session(&state, &host).await?;
        if !project_trimmed.is_empty() {
            session
                .project_cascades
                .lock()
                .await
                .insert(project_trimmed.clone(), cascade_id.clone());
        }
        let sub_id = state.next_subscription_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = tokio::sync::watch::channel(false);
        let active_streams = Arc::clone(&state.active_streams);
        let host_name = host.clone();
        let mut active = state.active_subscription.lock().await;
        if let Some(prev) = active.take() {
            prev.stop();
        }
        let handle = tokio::spawn(async move {
            chat::subscribe_conversation(
                &session.remote,
                cascade_id,
                project_trimmed,
                extra_roots,
                active_streams,
                rx,
                on_update,
            )
            .await;
        });
        *active = Some(ActiveSubscription {
            id: sub_id,
            host: host_name,
            cancel: tx,
            handle,
        });
        Ok(sub_id)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn unsubscribe_conversation(
    state: State<'_, AppState>,
    subscription_id: Option<u64>,
) -> CommandResult<()> {
    let mut active = state.active_subscription.lock().await;
    if active
        .as_ref()
        .is_some_and(|sub| subscription_id.is_none_or(|id| id == sub.id))
        && let Some(sub) = active.take()
    {
        sub.stop();
    }
    Ok(())
}

/// Multi-subscriber variant used by Remote Workspace clients so remote viewing
/// never displaces the host desktop's own `active_subscription`.
async fn subscribe_conversation_remote(
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    project: Option<String>,
    roots: Option<Vec<String>>,
    on_update: Channel<chat::ConversationStreamEvent>,
) -> CommandResult<u64> {
    Box::pin(async {
        let cascade_id = chat::validate_cascade_id(&cascade_id)?.to_owned();
        let project_trimmed = project.unwrap_or_default().trim().to_owned();
        let extra_roots: Vec<String> = {
            let store = state.workspaces.lock().await;
            if let Some(root_list) = roots.filter(|list| !list.is_empty()) {
                root_list
                    .into_iter()
                    .filter(|r| store.contains_path(&host, r))
                    .collect()
            } else if !project_trimmed.is_empty() {
                store
                    .resolve_workspace_paths(&host, None, &project_trimmed, None)
                    .unwrap_or_default()
            } else {
                Vec::new()
            }
        };
        let session = session(&state, &host).await?;
        if !project_trimmed.is_empty() {
            session
                .project_cascades
                .lock()
                .await
                .insert(project_trimmed.clone(), cascade_id.clone());
        }
        let sub_id = state.next_subscription_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = tokio::sync::watch::channel(false);
        let active_streams = Arc::clone(&state.active_streams);
        let host_name = host.clone();
        let handle = tokio::spawn(async move {
            chat::subscribe_conversation(
                &session.remote,
                cascade_id,
                project_trimmed,
                extra_roots,
                active_streams,
                rx,
                on_update,
            )
            .await;
        });
        state.remote_subscriptions.lock().await.insert(
            sub_id,
            ActiveSubscription {
                id: sub_id,
                host: host_name,
                cancel: tx,
                handle,
            },
        );
        Ok(sub_id)
    })
    .await
    .map_err(error)
}

async fn unsubscribe_conversation_remote(
    state: State<'_, AppState>,
    subscription_id: Option<u64>,
) -> CommandResult<()> {
    let mut remotes = state.remote_subscriptions.lock().await;
    if let Some(id) = subscription_id {
        if let Some(sub) = remotes.remove(&id) {
            sub.stop();
        }
    } else {
        for (_, sub) in remotes.drain() {
            sub.stop();
        }
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn send_message(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    project: String,
    model: String,
    text: String,
    cascade_id: Option<String>,
    images: Option<Vec<chat::ImageAttachment>>,
    effort: Option<String>,
    ephemeral: Option<bool>,
    workspace_id: Option<String>,
    workspace_paths: Option<Vec<String>>,
    on_update: Channel<chat::ChatEvent>,
) -> CommandResult<String> {
    Box::pin(async {
        let existing_cascade = cascade_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let project_trimmed = project.trim().to_owned();
        let effective_paths = {
            let store = state.workspaces.lock().await;
            resolve_dispatch_workspace_paths(
                &store,
                &host,
                existing_cascade,
                workspace_id.as_deref(),
                &project_trimmed,
                workspace_paths.as_deref(),
            )?
        };
        let primary_project = effective_paths
            .first()
            .cloned()
            .unwrap_or_else(|| project_trimmed.clone());
        let session = session(&state, &host).await?;
        if !effective_paths.is_empty() && text.trim().starts_with("/swarm ") {
            for uri in chat::build_workspace_uris(&effective_paths)? {
                session
                    .remote
                    .unary("AddTrackedWorkspace", json!({"workspace": uri}))
                    .await?;
            }
        }
        let cascade_id = match existing_cascade {
            Some(existing) => chat::validate_cascade_id(existing)?.to_owned(),
            None => chat::start_with_paths(&session.remote, &effective_paths).await?,
        };
        let lock = session
            .active_cascades
            .lock()
            .await
            .entry(cascade_id.clone())
            .or_default()
            .clone();
        let _guard = lock
            .try_lock()
            .context("This conversation already has a message in progress")?;
        let _stream_guard = ActiveStreamGuard::acquire(&state.active_streams);
        let is_ephemeral = ephemeral.unwrap_or(false);
        if !is_ephemeral && !primary_project.is_empty() {
            session
                .project_cascades
                .lock()
                .await
                .insert(primary_project.clone(), cascade_id.clone());
        }
        let _ = on_update.send(chat::ChatEvent::Started {
            cascade_id: cascade_id.clone(),
        });

        if !is_ephemeral {
            let fallback_title = fallback_title_from_input(&text);
            let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
            let now = logging::now_utc_iso8601();
            let resolved_uris = if !effective_paths.is_empty() {
                chat::build_workspace_uris(&effective_paths).unwrap_or_default()
            } else {
                Vec::new()
            };
            let resolved_paths: Vec<String> = resolved_uris
                .iter()
                .enumerate()
                .map(|(idx, uri)| {
                    chat::workspace_path_from_uri(uri)
                        .or_else(|| effective_paths.get(idx).cloned())
                        .unwrap_or_default()
                })
                .filter(|p| !p.is_empty())
                .collect();
            let mut guard = state.conversations.lock().await;
            let list = guard.entry(cache_key.clone()).or_default();
            if let Some(existing) = list.iter_mut().find(|c| c.cascade_id == cascade_id) {
                existing.updated_at = Some(now.clone());
                if existing.title.is_empty() {
                    existing.title = fallback_title;
                }
            } else {
                list.insert(
                    0,
                    chat::ConversationSummary {
                        cascade_id: cascade_id.clone(),
                        title: fallback_title,
                        step_count: 1,
                        status: "running".to_owned(),
                        created_at: Some(now.clone()),
                        updated_at: Some(now),
                        workspace_uris: resolved_uris,
                        workspace_paths: resolved_paths,
                        project_id: None,
                        archived: false,
                        pinned: false,
                        swarm: None,
                    },
                );
                list.truncate(80);
            }
            if let Ok(path) = conversations_file(&app).await {
                let _ = save_conversations(&path, &guard).await;
            }
        }

        let opts = chat::SendOptions {
            effort: normalize_optional_effort(effort),
            response_language: configured_response_language(&state).await,
            images: images.unwrap_or_default(),
            approval_policy: None,
        };
        chat::send_message_in_roots(
            &session.remote,
            &cascade_id,
            &effective_paths,
            &model,
            text,
            opts,
            on_update,
        )
        .await?;
        Ok(cascade_id)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn fork_conversation(
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    step_index: Option<usize>,
) -> CommandResult<chat::ForkResult> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        chat_ops::fork_conversation(&session.remote, &cascade_id, step_index).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn get_suggested_user_input(
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
) -> CommandResult<chat_ops::SuggestedUserInputResult> {
    Box::pin(async {
        let cascade_id = chat::validate_cascade_id(&cascade_id)?.to_owned();
        let session = session(&state, &host).await?;
        chat_ops::get_suggested_user_input(&session.remote, &cascade_id).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn move_conversation_project(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    project_path: String,
    workspace_id: Option<String>,
    workspace_paths: Option<Vec<String>>,
) -> CommandResult<String> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let cascade_id = chat::validate_cascade_id(&cascade_id)?.to_owned();
        let target_paths = state
            .workspaces
            .lock()
            .await
            .resolve_workspace_paths(
                &host,
                workspace_id.as_deref(),
                &project_path,
                workspace_paths.as_deref(),
            )
            .unwrap_or_else(|_| vec![project_path.trim().to_owned()]);
        let uris =
            chat_ops::move_conversation_workspace(&session.remote, &cascade_id, &target_paths)
                .await?;
        let norm_paths: Vec<String> = uris
            .iter()
            .enumerate()
            .map(|(idx, uri)| {
                chat::workspace_path_from_uri(uri)
                    .or_else(|| target_paths.get(idx).cloned())
                    .unwrap_or_default()
            })
            .filter(|p| !p.is_empty())
            .collect();
        let primary_uri = uris.first().cloned().unwrap_or_default();

        session
            .project_cascades
            .lock()
            .await
            .retain(|_, active| active != &cascade_id);

        let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
        let updated_list = {
            let mut guard = state.conversations.lock().await;
            let list = guard.entry(cache_key).or_default();
            if let Some(existing) = list.iter_mut().find(|item| item.cascade_id == cascade_id) {
                existing.workspace_uris = uris;
                existing.workspace_paths = norm_paths;
                existing.updated_at = Some(logging::now_utc_iso8601());
            }
            let snapshot = list.clone();
            if let Ok(path) = conversations_file(&app).await {
                let _ = save_conversations(&path, &guard).await;
            }
            snapshot
        };
        emit_app_and_remote_event(
            &app,
            &state.remote_workspace,
            "conversations:updated",
            json!({
                "host": host,
                "conversations": updated_list,
            }),
        )
        .await;
        Ok(primary_uri)
    })
    .await
    .map_err(error)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn edit_and_resend(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    step_index: usize,
    text: String,
    model: String,
    project: Option<String>,
    images: Option<Vec<chat::ImageAttachment>>,
    effort: Option<String>,
    approval_policy: Option<String>,
    channel: Channel<chat::ChatEvent>,
) -> CommandResult<chat::EditResendResult> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let cascade_id = chat::validate_cascade_id(&cascade_id)?.to_owned();
        let lock = session
            .active_cascades
            .lock()
            .await
            .entry(cascade_id.clone())
            .or_default()
            .clone();
        let _guard = lock
            .try_lock()
            .context("This conversation already has a message in progress")?;
        let _stream_guard = ActiveStreamGuard::acquire(&state.active_streams);

        let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
        let resolved_project = match project.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => p.to_owned(),
            None => state
                .conversations
                .lock()
                .await
                .get(&cache_key)
                .and_then(|list| list.iter().find(|item| item.cascade_id == cascade_id))
                .and_then(|item| item.workspace_paths.first().cloned())
                .unwrap_or_default(),
        };

        let effective_policy = resolve_effective_approval_policy(&state, approval_policy).await;
        let opts = chat::SendOptions {
            effort: normalize_optional_effort(effort),
            response_language: configured_response_language(&state).await,
            images: images.unwrap_or_default(),
            approval_policy: Some(effective_policy),
        };
        let result = chat_ops::edit_and_resend_streaming(
            &session.remote,
            &cascade_id,
            &resolved_project,
            step_index,
            &text,
            &model,
            opts,
            channel,
        )
        .await?;

        if !resolved_project.is_empty() {
            session
                .project_cascades
                .lock()
                .await
                .insert(resolved_project.clone(), result.cascade_id.clone());
        }

        let now = logging::now_utc_iso8601();
        {
            let mut guard = state.conversations.lock().await;
            let list = guard.entry(cache_key).or_default();
            if result.cascade_id == cascade_id {
                if let Some(existing) = list.iter_mut().find(|c| c.cascade_id == cascade_id) {
                    existing.updated_at = Some(now);
                }
            } else {
                if !list.iter().any(|c| c.cascade_id == result.cascade_id) {
                    let prev = list.iter().find(|c| c.cascade_id == cascade_id).cloned();
                    let fallback_title = prev
                        .as_ref()
                        .map(|c| c.title.clone())
                        .filter(|t| !t.is_empty())
                        .unwrap_or_else(|| fallback_title_from_input(&text));
                    let (workspace_uris, workspace_paths) = match prev {
                        Some(p) => (p.workspace_uris, p.workspace_paths),
                        None if !resolved_project.is_empty() => {
                            let uris = chat::workspace_uri(&resolved_project)
                                .map(|u| vec![u])
                                .unwrap_or_default();
                            (uris, vec![resolved_project])
                        }
                        None => (Vec::new(), Vec::new()),
                    };
                    list.insert(
                        0,
                        chat::ConversationSummary {
                            cascade_id: result.cascade_id.clone(),
                            title: fallback_title,
                            step_count: 1,
                            status: "idle".to_owned(),
                            created_at: Some(now.clone()),
                            updated_at: Some(now),
                            workspace_uris,
                            workspace_paths,
                            project_id: None,
                            archived: false,
                            pinned: false,
                            swarm: None,
                        },
                    );
                    truncate_conversation_cache_preserving_source(list, &cascade_id);
                }
            }
            if let Ok(path) = conversations_file(&app).await {
                let _ = save_conversations(&path, &guard).await;
            }
        }

        Ok(result)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn export_conversation_markdown(
    state: State<'_, AppState>,
    host: String,
    cascade_id: String,
    title: Option<String>,
    include_tools: Option<bool>,
) -> CommandResult<String> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let cascade_id = chat::validate_cascade_id(&cascade_id)?.to_owned();
        let loaded = chat::load_conversation(&session.remote, &cascade_id).await?;
        let effective_title = match title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(t) => t.to_owned(),
            None => {
                let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
                state
                    .conversations
                    .lock()
                    .await
                    .get(&cache_key)
                    .and_then(|list| list.iter().find(|item| item.cascade_id == cascade_id))
                    .map(|item| item.title.clone())
                    .unwrap_or_default()
            }
        };
        Ok(chat_ops::export_conversation_markdown(
            &loaded,
            &effective_title,
            include_tools.unwrap_or(true),
        ))
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn get_slash_commands(
    state: State<'_, AppState>,
    host: String,
    project: Option<String>,
) -> CommandResult<Vec<chat::SlashCommandItem>> {
    Box::pin(async {
        match session(&state, &host).await {
            Ok(sess) => chat_ops::get_slash_commands(&sess.remote, project.as_deref()).await,
            Err(_) => Ok(chat_ops::builtin_slash_commands()),
        }
    })
    .await
    .map_err(error)
}

#[tauri::command]
fn diagnose_error_zh(raw_error: String) -> chat::ErrorDiagnosis {
    chat_ops::diagnose_error_zh(&raw_error)
}

#[tauri::command]
async fn load_btw_threads(
    app: AppHandle,
    cascade_id: String,
) -> CommandResult<Vec<chat::BtwSideThread>> {
    Box::pin(async {
        let path = btw_threads_file(&app, &cascade_id).await?;
        chat_ops::load_btw_threads(&path).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn save_btw_threads(
    app: AppHandle,
    cascade_id: String,
    threads: Vec<chat::BtwSideThread>,
) -> CommandResult<()> {
    Box::pin(async {
        let path = btw_threads_file(&app, &cascade_id).await?;
        if threads.is_empty() {
            chat_ops::remove_btw_threads_file(&path).await;
            Ok(())
        } else {
            chat_ops::save_btw_threads(&path, &threads).await
        }
    })
    .await
    .map_err(error)
}

async fn active_cascade(session: &HostSession, project: &str) -> Option<String> {
    session.project_cascades.lock().await.get(project).cloned()
}

async fn resolve_swarm_cascade(
    session: &HostSession,
    project: &str,
    cascade_id: Option<String>,
) -> Result<Option<String>> {
    match cascade_id {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(chat::validate_cascade_id(trimmed)?.to_owned()))
            }
        }
        None => Ok(active_cascade(session, project).await),
    }
}

#[tauri::command]
async fn swarm_snapshot(
    state: State<'_, AppState>,
    host: String,
    project: String,
    cascade_id: Option<String>,
) -> CommandResult<swarm::Board> {
    async {
        let session = session(&state, &host).await?;
        match resolve_swarm_cascade(&session, &project, cascade_id).await? {
            Some(cascade) => swarm::snapshot(&session.remote, &cascade).await,
            None => Ok(swarm::Board::default()),
        }
    }
    .await
    .map_err(error)
}

#[tauri::command]
async fn swarm_transcript(
    state: State<'_, AppState>,
    host: String,
    project: String,
    cascade_id: Option<String>,
    member: String,
) -> CommandResult<Vec<swarm::Entry>> {
    async {
        let session = session(&state, &host).await?;
        let cascade = resolve_swarm_cascade(&session, &project, cascade_id)
            .await?
            .context("No active conversation")?;
        swarm::transcript(&session.remote, &cascade, &member).await
    }
    .await
    .map_err(error)
}

#[tauri::command]
async fn swarm_stop(
    state: State<'_, AppState>,
    host: String,
    project: String,
    cascade_id: Option<String>,
    member: String,
) -> CommandResult<()> {
    async {
        let session = session(&state, &host).await?;
        let cascade = resolve_swarm_cascade(&session, &project, cascade_id)
            .await?
            .context("No active conversation")?;
        swarm::stop(&session.remote, &cascade, &member).await
    }
    .await
    .map_err(error)
}

async fn project_session(state: &AppState, host: &str, project: &str) -> Result<Arc<HostSession>> {
    ensure_registered_project(state, host, project).await?;
    session(state, host).await
}

async fn ensure_registered_project(state: &AppState, host: &str, project: &str) -> Result<()> {
    if !state.workspaces.lock().await.contains_path(host, project) {
        bail!("unknownProject");
    }
    Ok(())
}

#[tauri::command]
async fn list_project_dir(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
) -> CommandResult<Vec<files::Entry>> {
    let session = project_session(&state, &host, &project)
        .await
        .map_err(error)?;
    files::list(&session.remote, &project, &path)
        .await
        .map_err(error)
}

const MAX_BINARY_PREVIEW_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ProjectBinaryFile {
    path: String,
    base64: String,
    size_bytes: u64,
    too_large: bool,
    mime_type: String,
}

fn clamp_binary_preview_max_bytes(max_bytes: Option<u64>) -> usize {
    match max_bytes {
        Some(v) if v > 0 => v.min(MAX_BINARY_PREVIEW_BYTES as u64) as usize,
        _ => MAX_BINARY_PREVIEW_BYTES,
    }
}

fn guess_binary_preview_mime(path: &str) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("flac") => "audio/flac",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("ogv") => "video/ogg",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
async fn read_project_file(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
) -> CommandResult<String> {
    let session = project_session(&state, &host, &project)
        .await
        .map_err(error)?;
    files::read(&session.remote, &project, &path)
        .await
        .map_err(error)
}

#[tauri::command]
async fn read_project_file_binary(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
    max_bytes: Option<u64>,
) -> CommandResult<ProjectBinaryFile> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    let session = project_session(&state, &host, &project)
        .await
        .map_err(error)?;
    let limit = clamp_binary_preview_max_bytes(max_bytes);
    let mime_type = guess_binary_preview_mime(&path).to_owned();
    match files::read_binary(&session.remote, &project, &path, limit)
        .await
        .map_err(error)?
    {
        files::BinaryReadResult::Bytes(bytes) => {
            let size_bytes = bytes.len() as u64;
            Ok(ProjectBinaryFile {
                path,
                base64: STANDARD.encode(&bytes),
                size_bytes,
                too_large: false,
                mime_type,
            })
        }
        files::BinaryReadResult::TooLarge(size_bytes) => Ok(ProjectBinaryFile {
            path,
            base64: String::new(),
            size_bytes,
            too_large: true,
            mime_type,
        }),
    }
}

#[tauri::command]
async fn save_project_file(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
    content: String,
    previous: String,
) -> CommandResult<()> {
    let session = project_session(&state, &host, &project)
        .await
        .map_err(error)?;
    let _mutation = session.file_mutations.lock().await;
    files::write(&session.remote, &project, &path, &content, &previous)
        .await
        .map_err(error)
}

#[tauri::command]
async fn create_project_entry(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
    name: String,
    directory: bool,
) -> CommandResult<()> {
    let session = project_session(&state, &host, &project)
        .await
        .map_err(error)?;
    let _mutation = session.file_mutations.lock().await;
    files::create(&session.remote, &project, &path, &name, directory)
        .await
        .map_err(error)
}

#[tauri::command]
async fn rename_project_entry(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
    name: String,
    directory: bool,
) -> CommandResult<()> {
    let session = project_session(&state, &host, &project)
        .await
        .map_err(error)?;
    let _mutation = session.file_mutations.lock().await;
    files::rename(&session.remote, &project, &path, &name, directory)
        .await
        .map_err(error)
}

#[tauri::command]
async fn delete_project_entry(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
    directory: bool,
) -> CommandResult<()> {
    let session = project_session(&state, &host, &project)
        .await
        .map_err(error)?;
    let _mutation = session.file_mutations.lock().await;
    files::delete(&session.remote, &project, &path, directory)
        .await
        .map_err(error)
}

#[tauri::command]
async fn cancel_chat(
    state: State<'_, AppState>,
    host: String,
    project: String,
    cascade_id: Option<String>,
) -> CommandResult<()> {
    if let Some(cid) = cascade_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let sess = session(&state, &host).await.map_err(error)?;
        let valid = chat::validate_cascade_id(cid).map_err(error)?;
        return chat::cancel(&sess.remote, valid).await.map_err(error);
    }
    let (session, cascade) = require_cascade(&state, &host, &project)
        .await
        .map_err(error)?;
    chat::cancel(&session.remote, &cascade).await.map_err(error)
}

#[tauri::command]
async fn respond_approval(
    state: State<'_, AppState>,
    host: String,
    project: String,
    cascade_id: Option<String>,
    response: chat::ApprovalResponse,
) -> CommandResult<()> {
    if let Some(cid) = cascade_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let sess = session(&state, &host).await.map_err(error)?;
        let valid = chat::validate_cascade_id(cid).map_err(error)?;
        return chat::respond_approval(&sess.remote, valid, response)
            .await
            .map_err(error);
    }
    let (session, cascade) = require_cascade(&state, &host, &project)
        .await
        .map_err(error)?;
    chat::respond_approval(&session.remote, &cascade, response)
        .await
        .map_err(error)
}

#[tauri::command]
async fn get_diffs(
    state: State<'_, AppState>,
    host: String,
    project: String,
    roots: Option<Vec<String>>,
) -> CommandResult<Vec<chat::FileDiffItem>> {
    let (session, cascade) = require_cascade(&state, &host, &project)
        .await
        .map_err(error)?;
    let effective_roots = match roots {
        Some(list) if !list.is_empty() => {
            for r in &list {
                ensure_registered_project(&state, &host, r)
                    .await
                    .map_err(error)?;
            }
            list
        }
        _ => vec![project],
    };
    chat::get_diffs_in_roots(&session.remote, &cascade, &effective_roots)
        .await
        .map_err(error)
}

#[tauri::command]
async fn discard_diff(
    state: State<'_, AppState>,
    host: String,
    project: String,
    diffs: Vec<chat::ReviewedDiff>,
    roots: Option<Vec<String>>,
) -> CommandResult<()> {
    let (session, cascade) = require_cascade(&state, &host, &project)
        .await
        .map_err(error)?;
    let effective_roots = match roots {
        Some(list) if !list.is_empty() => {
            for r in &list {
                ensure_registered_project(&state, &host, r)
                    .await
                    .map_err(error)?;
            }
            list
        }
        _ => vec![project],
    };
    let lock = session
        .active_cascades
        .lock()
        .await
        .entry(cascade.clone())
        .or_default()
        .clone();
    let _guard = lock
        .try_lock()
        .map_err(|_| "请等待当前会话完成后再撤销。".to_owned())?;
    let _mutation = session.file_mutations.lock().await;
    chat::discard_diff_in_roots(&session.remote, &cascade, &effective_roots, diffs)
        .await
        .map_err(error)
}

#[tauri::command]
async fn terminal_open(
    state: State<'_, AppState>,
    host: String,
    cwd: Option<String>,
    cols: u32,
    rows: u32,
    on_event: Channel<terminal::TerminalEvent>,
) -> CommandResult<String> {
    Box::pin(async {
        logging::info(&format!("terminal_open host={host}"));
        // Independent terminal: resolves target directly and NEVER reuses Remote's SSH handle.
        let target = state.ssh.resolve_target(&host).await?;
        state
            .terminals
            .open(target, cwd.as_deref(), cols, rows, move |event| {
                let _ = on_event.send(event);
            })
            .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn terminal_write(state: State<'_, AppState>, id: String, data: String) -> CommandResult<()> {
    state
        .terminals
        .write(&id, data.as_bytes())
        .await
        .map_err(error)
}

#[tauri::command]
async fn terminal_resize(
    state: State<'_, AppState>,
    id: String,
    cols: u32,
    rows: u32,
) -> CommandResult<()> {
    state.terminals.resize(&id, cols, rows).await.map_err(error)
}

#[tauri::command]
async fn terminal_close(state: State<'_, AppState>, id: String) -> CommandResult<()> {
    state.terminals.close(&id).await.map_err(error)
}

#[tauri::command]
async fn search_file_candidates(
    state: State<'_, AppState>,
    host: String,
    project: String,
    query: String,
    refresh: bool,
    roots: Option<Vec<String>>,
) -> CommandResult<Vec<file_candidates::FileCandidate>> {
    async {
        if let Some(root_list) = roots
            && !root_list.is_empty()
        {
            for root in &root_list {
                ensure_registered_project(&state, &host, root).await?;
            }
            if root_list.len() > 1 {
                let target = state.ssh.resolve_target(&host).await?;
                return state
                    .file_candidates
                    .search_multi(&host, &root_list, query, refresh, target)
                    .await;
            }
            return state
                .file_candidates
                .search(
                    &host,
                    &root_list[0],
                    query,
                    refresh,
                    state.ssh.resolve_target(&host),
                )
                .await;
        }
        ensure_registered_project(&state, &host, &project).await?;
        state
            .file_candidates
            .search(&host, &project, query, refresh, state.ssh.resolve_target(&host))
            .await
    }
    .await
    .map_err(error)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn search_workspace(
    state: State<'_, AppState>,
    host: String,
    project: String,
    query: String,
    case_sensitive: Option<bool>,
    is_regex: Option<bool>,
    max_results: Option<usize>,
    roots: Option<Vec<String>>,
) -> CommandResult<Vec<files::WorkspaceSearchMatch>> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        if let Some(root_list) = roots
            && !root_list.is_empty()
        {
            for root in &root_list {
                ensure_registered_project(&state, &host, root).await?;
            }
            if root_list.len() > 1 {
                return files::search_workspace_multi(
                    &target,
                    &root_list,
                    &query,
                    case_sensitive.unwrap_or(false),
                    is_regex.unwrap_or(false),
                    max_results.unwrap_or(200),
                )
                .await;
            }
            return files::search_workspace(
                &target,
                &root_list[0],
                &query,
                case_sensitive.unwrap_or(false),
                is_regex.unwrap_or(false),
                max_results.unwrap_or(200),
            )
            .await;
        }
        ensure_registered_project(&state, &host, &project).await?;
        files::search_workspace(
            &target,
            &project,
            &query,
            case_sensitive.unwrap_or(false),
            is_regex.unwrap_or(false),
            max_results.unwrap_or(200),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn replace_in_workspace(
    state: State<'_, AppState>,
    host: String,
    project: String,
    query: String,
    replacement: String,
    paths: Option<Vec<String>>,
    case_sensitive: Option<bool>,
) -> CommandResult<files::ReplaceResult> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        let active_session = session(&state, &host).await.ok();
        let _mutation = match active_session.as_ref() {
            Some(sess) => Some(sess.file_mutations.lock().await),
            None => None,
        };
        files::replace_in_workspace(
            &target,
            &project,
            &query,
            &replacement,
            paths,
            case_sensitive.unwrap_or(false),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn reveal_in_explorer(
    state: State<'_, AppState>,
    host: String,
    path: String,
) -> CommandResult<()> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        files::reveal_in_explorer(&target, &path).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn open_in_external_editor(
    state: State<'_, AppState>,
    host: String,
    path: String,
    line: Option<usize>,
    column: Option<usize>,
    editor: Option<String>,
) -> CommandResult<()> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let effective_editor = match editor.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(ed) => ed.to_owned(),
            None => state.ssh.get_settings().await?.external_editor,
        };
        files::open_in_external_editor(&target, &path, line, column, &effective_editor).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_status(
    state: State<'_, AppState>,
    host: String,
    project: String,
) -> CommandResult<git_ops::GitStatusSummary> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::status_summary(&target, &project).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_file_diff(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
    staged: bool,
) -> CommandResult<git_ops::GitFileDiff> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::file_diff(&target, &project, &path, staged).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_stage(
    state: State<'_, AppState>,
    host: String,
    project: String,
    paths: Vec<String>,
) -> CommandResult<()> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::stage(&target, &project, &paths).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_unstage(
    state: State<'_, AppState>,
    host: String,
    project: String,
    paths: Vec<String>,
) -> CommandResult<()> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::unstage(&target, &project, &paths).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_discard_file(
    state: State<'_, AppState>,
    host: String,
    project: String,
    path: String,
    untracked: Option<bool>,
) -> CommandResult<()> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        let active_session = session(&state, &host).await.ok();
        let _mutation = match active_session.as_ref() {
            Some(sess) => Some(sess.file_mutations.lock().await),
            None => None,
        };
        let is_untracked = match untracked {
            Some(flag) => flag,
            None => git_ops::status_summary(&target, &project)
                .await
                .map(|summary| summary.untracked.iter().any(|entry| entry.path == path))
                .unwrap_or(false),
        };
        git_ops::discard_file(&target, &project, &path, is_untracked).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_commit(
    state: State<'_, AppState>,
    host: String,
    project: String,
    message: String,
) -> CommandResult<git_ops::GitCommitResult> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::commit(&target, &project, &message).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_branches(
    state: State<'_, AppState>,
    host: String,
    project: String,
) -> CommandResult<Vec<git_ops::GitBranchInfo>> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::branches(&target, &project).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_checkout(
    state: State<'_, AppState>,
    host: String,
    project: String,
    branch: String,
    create: Option<bool>,
) -> CommandResult<()> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::checkout(&target, &project, &branch, create.unwrap_or(false)).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_push(
    state: State<'_, AppState>,
    host: String,
    project: String,
) -> CommandResult<String> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::push(&target, &project).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_pull(
    state: State<'_, AppState>,
    host: String,
    project: String,
) -> CommandResult<String> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::pull(&target, &project).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_log(
    state: State<'_, AppState>,
    host: String,
    project: String,
    limit: Option<usize>,
) -> CommandResult<Vec<git_ops::GitCommitEntry>> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::log_commits(&target, &project, limit.unwrap_or(25)).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_commit_files(
    state: State<'_, AppState>,
    host: String,
    project: String,
    hash: String,
) -> CommandResult<Vec<git_ops::GitCommitFile>> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::commit_files(&target, &project, &hash).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_commit_file_diff(
    state: State<'_, AppState>,
    host: String,
    project: String,
    hash: String,
    path: String,
) -> CommandResult<git_ops::GitFileDiff> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::commit_file_diff(&target, &project, &hash, &path).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_stash_list(
    state: State<'_, AppState>,
    host: String,
    project: String,
) -> CommandResult<Vec<git_ops::GitStashEntry>> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::stash_list(&target, &project).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_stash_apply(
    state: State<'_, AppState>,
    host: String,
    project: String,
    index: String,
) -> CommandResult<()> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::stash_apply(&target, &project, &index).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn git_stash_drop(
    state: State<'_, AppState>,
    host: String,
    project: String,
    index: String,
) -> CommandResult<()> {
    Box::pin(async {
        ensure_registered_project(&state, &host, &project).await?;
        let target = state.ssh.resolve_target(&host).await?;
        git_ops::stash_drop(&target, &project, &index).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn list_customizations(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<diagnostics::CustomizationInventory> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        let mut inventory = diagnostics::list_customizations(&target, data_dir_name).await?;
        if let Ok(active) = session(&state, &host).await {
            diagnostics::merge_live_ls_plugins(&mut inventory.plugins, &active.remote).await;
        }
        Ok(inventory)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn toggle_mcp_server(
    state: State<'_, AppState>,
    host: String,
    name: String,
    enabled: bool,
) -> CommandResult<()> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        diagnostics::toggle_mcp_server(&target, data_dir_name, &name, enabled).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn toggle_ls_plugin(
    state: State<'_, AppState>,
    host: String,
    plugin_id: String,
    enabled: bool,
) -> CommandResult<diagnostics::LsPluginActionResult> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let active = session(&state, &host).await.ok();
        diagnostics::toggle_ls_plugin(
            &target,
            &plugin_id,
            enabled,
            active.as_ref().map(|s| &s.remote),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn uninstall_ls_plugin(
    state: State<'_, AppState>,
    host: String,
    plugin_id: String,
    path: Option<String>,
) -> CommandResult<diagnostics::LsPluginActionResult> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        let active = session(&state, &host).await.ok();
        diagnostics::uninstall_ls_plugin(
            &target,
            data_dir_name,
            &plugin_id,
            path.as_deref(),
            active.as_ref().map(|s| &s.remote),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn get_marketplace_customization(
    state: State<'_, AppState>,
    host: String,
    catalog_id: String,
    include_preview: Option<bool>,
) -> CommandResult<Option<diagnostics::MarketplaceCustomizationInfo>> {
    Box::pin(async {
        let active = session(&state, &host).await?;
        diagnostics::get_marketplace_customization(
            &active.remote,
            &catalog_id,
            include_preview.unwrap_or(false),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn install_marketplace_customization(
    state: State<'_, AppState>,
    host: String,
    catalog_id: String,
    bundle_id: Option<String>,
) -> CommandResult<diagnostics::MarketplaceInstallResult> {
    Box::pin(async {
        let active = session(&state, &host).await?;
        diagnostics::install_marketplace_customization(
            &active.remote,
            &catalog_id,
            bundle_id.as_deref(),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn list_plugin_auth_providers(
    state: State<'_, AppState>,
    host: String,
    plugin_id: Option<String>,
    sync_remote_sign_ins: Option<bool>,
) -> CommandResult<Vec<diagnostics::PluginAuthProviderItem>> {
    Box::pin(async {
        let active = session(&state, &host).await?;
        diagnostics::list_plugin_auth_providers(
            &active.remote,
            plugin_id.as_deref(),
            sync_remote_sign_ins,
        )
        .await
    })
    .await
    .map_err(error)
}

async fn start_plugin_auth_sign_in_inner(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    plugin_id: String,
    provider: String,
    account_id: Option<String>,
    add_account: Option<bool>,
    open_browser: Option<bool>,
    force_paste: bool,
) -> CommandResult<diagnostics::StartPluginAuthSignInResult> {
    Box::pin(async {
        let active = session(&state, &host).await?;
        let res = diagnostics::start_plugin_auth_sign_in(
            &active.remote,
            &plugin_id,
            &provider,
            account_id.as_deref(),
            add_account,
            force_paste,
        )
        .await?;
        if open_browser.unwrap_or(true)
            && let Err(err) = app.opener().open_url(&res.auth_url, None::<&str>)
        {
            let host_label = url::Url::parse(&res.auth_url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_else(|| "unknown".to_owned());
            logging::info(&format!(
                "Failed to open plugin auth URL in system browser (host={host_label}): {err}"
            ));
        }
        Ok(res)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn start_plugin_auth_sign_in(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    plugin_id: String,
    provider: String,
    account_id: Option<String>,
    add_account: Option<bool>,
    open_browser: Option<bool>,
) -> CommandResult<diagnostics::StartPluginAuthSignInResult> {
    start_plugin_auth_sign_in_inner(
        app,
        state,
        host,
        plugin_id,
        provider,
        account_id,
        add_account,
        open_browser,
        false,
    )
    .await
}

#[tauri::command]
async fn submit_plugin_auth_secret(
    state: State<'_, AppState>,
    host: String,
    plugin_id: String,
    provider: String,
    secret: String,
    account_id: Option<String>,
    add_account: Option<bool>,
) -> CommandResult<diagnostics::SubmitPluginAuthSecretResult> {
    Box::pin(async {
        let active = session(&state, &host).await?;
        diagnostics::submit_plugin_auth_secret(
            &active.remote,
            &plugin_id,
            &provider,
            &secret,
            account_id.as_deref(),
            add_account,
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn sign_out_plugin_auth_provider(
    state: State<'_, AppState>,
    host: String,
    plugin_id: String,
    provider: String,
    account_id: Option<String>,
) -> CommandResult<()> {
    Box::pin(async {
        let active = session(&state, &host).await?;
        diagnostics::sign_out_plugin_auth_provider(
            &active.remote,
            &plugin_id,
            &provider,
            account_id.as_deref(),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn set_default_plugin_auth_account(
    state: State<'_, AppState>,
    host: String,
    plugin_id: String,
    provider: String,
    account_id: String,
) -> CommandResult<()> {
    Box::pin(async {
        let active = session(&state, &host).await?;
        diagnostics::set_default_plugin_auth_account(
            &active.remote,
            &plugin_id,
            &provider,
            &account_id,
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn read_customization_file(
    state: State<'_, AppState>,
    host: String,
    path: String,
) -> CommandResult<String> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        diagnostics::read_customization_file(&target, data_dir_name, &path).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn write_customization_file(
    state: State<'_, AppState>,
    host: String,
    path: String,
    content: String,
) -> CommandResult<String> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        diagnostics::write_customization_file(&target, data_dir_name, &path, &content).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn create_customization_item(
    state: State<'_, AppState>,
    host: String,
    kind: String,
    name: String,
    content: String,
) -> CommandResult<String> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        diagnostics::create_customization_item(&target, data_dir_name, &kind, &name, &content).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn probe_mcp_server(
    state: State<'_, AppState>,
    host: String,
    command: String,
    args: Option<Vec<String>>,
) -> CommandResult<diagnostics::McpProbeResult> {
    Box::pin(async {
        let cmd = command.trim();
        if (cmd.starts_with("http://") || cmd.starts_with("https://"))
            && let Ok(active) = session(&state, &host).await
            && let Some(result) =
                diagnostics::probe_mcp_server_auth_via_ls(&active.remote, cmd).await
        {
            return Ok(result);
        }
        let target = state.ssh.resolve_target(&host).await?;
        diagnostics::probe_mcp_server(&target, &command, &args.unwrap_or_default()).await
    })
    .await
    .map_err(error)
}

#[derive(Serialize)]
#[serde(untagged)]
enum ComposerDraftLoad {
    Disabled(bool),
    Loaded(draft_storage::DraftSnapshot),
}

#[tauri::command]
async fn load_composer_drafts(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CommandResult<ComposerDraftLoad> {
    let _guard = state.draft_storage.lock().await;
    if !state.ssh.get_settings().await.map_err(error)?.persist_composer_drafts {
        return Ok(ComposerDraftLoad::Disabled(false));
    }
    let path = app.path().app_data_dir()
        .map_err(|_| "Unable to open draft storage")?
        .join("composer-drafts.sqlite");
    let store = tokio::task::spawn_blocking(move || draft_storage::load(&path))
        .await
        .map_err(|_| "Unable to load drafts".to_owned())?
        .map_err(|_| "Unable to load drafts".to_owned())?;
    Ok(ComposerDraftLoad::Loaded(store))
}

#[tauri::command]
async fn save_composer_drafts(
    app: AppHandle,
    state: State<'_, AppState>,
    expected_revision: String,
    store: draft_storage::DraftStore,
) -> CommandResult<Option<draft_storage::DraftMutation>> {
    let _guard = state.draft_storage.lock().await;
    if !state.ssh.get_settings().await.map_err(error)?.persist_composer_drafts {
        return Ok(None);
    }
    let path = composer_draft_path_for_write(&app).await?;
    tokio::task::spawn_blocking(move || draft_storage::save(&path, &expected_revision, store))
        .await
        .map_err(|_| "Unable to save drafts".to_owned())?
        .map(Some)
        .map_err(|_| "Unable to save drafts".to_owned())
}

async fn composer_draft_path_for_write(app: &AppHandle) -> CommandResult<PathBuf> {
    let dir = app.path().app_data_dir().map_err(|_| "Unable to open draft storage")?;
    fs::create_dir_all(&dir).await.map_err(|_| "Unable to open draft storage".to_owned())?;
    Ok(dir.join("composer-drafts.sqlite"))
}

#[tauri::command]
async fn composer_draft_revision(app: AppHandle, state: State<'_, AppState>) -> CommandResult<String> {
    let _guard = state.draft_storage.lock().await;
    let path = app.path().app_data_dir().map_err(|_| "Unable to open draft storage")?.join("composer-drafts.sqlite");
    tokio::task::spawn_blocking(move || draft_storage::revision(&path))
        .await
        .map_err(|_| "Unable to load draft revision".to_owned())?
        .map_err(|_| "Unable to load draft revision".to_owned())
}

#[tauri::command]
async fn clear_composer_drafts(
    app: AppHandle,
    state: State<'_, AppState>,
    expected_revision: String,
) -> CommandResult<draft_storage::DraftMutation> {
    let _guard = state.draft_storage.lock().await;
    let path = composer_draft_path_for_write(&app).await?;
    tokio::task::spawn_blocking(move || draft_storage::clear(&path, &expected_revision))
        .await
        .map_err(|_| "Unable to clear drafts".to_owned())?
        .map_err(|_| "Unable to clear drafts".to_owned())
}

#[tauri::command]
async fn get_storage_stats(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CommandResult<diagnostics::StorageStats> {
    Box::pin(async {
        let app_data_dir = app.path().app_data_dir()?;
        let log_path = logging::log_path();
        let browser_root = state.browser.browser_root_dir();
        diagnostics::get_storage_stats_with_browser(
            &app_data_dir,
            log_path.as_deref(),
            browser_root.as_deref(),
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn clear_app_caches(
    app: AppHandle,
    state: State<'_, AppState>,
    clear_logs: bool,
    clear_conversation_cache: bool,
    clear_snapshots: bool,
) -> CommandResult<diagnostics::CacheClearResult> {
    Box::pin(async {
        let app_data_dir = app.path().app_data_dir()?;
        let log_path = logging::log_path();
        if clear_conversation_cache {
            state.conversations.lock().await.clear();
        }
        diagnostics::clear_app_caches(
            &app_data_dir,
            log_path.as_deref(),
            clear_logs,
            clear_conversation_cache,
            clear_snapshots,
        )
        .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn scan_orphan_conversations(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<Vec<diagnostics::OrphanConversation>> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        let cache_key = conversation_cache_key(&host, data_dir_name);
        let mut known_set: std::collections::HashSet<String> = state
            .conversations
            .lock()
            .await
            .get(&cache_key)
            .map(|list| list.iter().map(|c| c.cascade_id.clone()).collect())
            .unwrap_or_default();
        if let Ok(sess) = session(&state, &host).await {
            known_set.extend(chat::list_non_orphan_ids(&sess.remote).await);
        }
        let known_ids: Vec<String> = known_set.into_iter().collect();
        diagnostics::scan_orphan_conversations(&target, data_dir_name, &known_ids).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn snapshot_conversation_index(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<diagnostics::SnapshotResult> {
    Box::pin(async {
        let data_dir_name = effective_data_dir_name(&state, &host).await?;
        let cache_key = conversation_cache_key(&host, data_dir_name);
        let mut ids: Vec<String> = state
            .conversations
            .lock()
            .await
            .get(&cache_key)
            .map(|list| list.iter().map(|c| c.cascade_id.clone()).collect())
            .unwrap_or_default();
        if ids.is_empty()
            && let Ok(sess) = session(&state, &host).await
        {
            ids = sess.remote.list_disk_conversation_ids(500).await;
        }
        let app_data_dir = app.path().app_data_dir()?;
        diagnostics::snapshot_conversation_index(&app_data_dir, &host, &ids).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn read_app_log_tail(lines: Option<usize>) -> CommandResult<String> {
    Box::pin(async {
        let Some(log_path) = logging::log_path() else {
            return Ok(String::new());
        };
        diagnostics::read_app_log_tail(&log_path, lines.unwrap_or(200)).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn read_task_log_tail(
    state: State<'_, AppState>,
    host: String,
    path: String,
    max_bytes: Option<usize>,
) -> CommandResult<diagnostics::TaskLogTail> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        diagnostics::read_task_log_tail(&target, &path, max_bytes.unwrap_or(32_768)).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn read_inline_image(
    state: State<'_, AppState>,
    host: String,
    path: String,
    project: Option<String>,
) -> CommandResult<diagnostics::InlineImageData> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        diagnostics::read_inline_image(&target, &path, project.as_deref()).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn read_artifact_file(
    state: State<'_, AppState>,
    host: String,
    path: String,
) -> CommandResult<diagnostics::ArtifactFileContent> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        diagnostics::read_artifact_file(&target, &path).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn read_html_preview(
    state: State<'_, AppState>,
    host: String,
    path: String,
    project: Option<String>,
) -> CommandResult<HtmlPreviewResponse> {
    Box::pin(async {
        let target = state.ssh.resolve_target(&host).await?;
        let entry = diagnostics::read_html_entry(&target, &path, project.as_deref()).await?;
        let token = uuid::Uuid::new_v4().to_string();
        let session = HtmlPreviewSession {
            host,
            base_dir: entry.base_dir,
            entry_html: entry.raw_html.clone(),
            project,
        };
        {
            let mut previews = state.html_previews.lock().await;
            previews.push_back((token.clone(), session));
            while previews.len() > 16 {
                previews.pop_front();
            }
        }
        #[cfg(windows)]
        let preview_url = format!("http://agpreview.localhost/{token}/__agpreview_entry__.html");
        #[cfg(not(windows))]
        let preview_url = format!("agpreview://localhost/{token}/__agpreview_entry__.html");
        Ok(HtmlPreviewResponse {
            path: entry.path,
            name: entry.name,
            preview_url,
            raw_html: entry.raw_html,
            size_bytes: entry.size_bytes,
        })
    })
    .await
    .map_err(error)
}

async fn serve_agpreview_request(
    app: &AppHandle,
    req_path: &str,
) -> tauri::http::Response<Vec<u8>> {
    let text_resp = |status: u16, msg: &str| {
        tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(msg.as_bytes().to_vec())
            .unwrap()
    };

    let trimmed = req_path.trim_start_matches('/');
    let Some((token, rel_raw)) = trimmed.split_once('/') else {
        return text_resp(404, "Missing preview token");
    };
    let Some(state) = app.try_state::<AppState>() else {
        return text_resp(500, "App state unavailable");
    };
    let session = {
        let previews = state.html_previews.lock().await;
        previews
            .iter()
            .rev()
            .find(|(t, _)| t == token)
            .map(|(_, s)| s.clone())
    };
    let Some(session) = session else {
        return text_resp(404, "Preview session expired");
    };

    let rel_clean = rel_raw.split(['?', '#']).next().unwrap_or(rel_raw);
    if rel_clean.is_empty() || rel_clean == "__agpreview_entry__.html" {
        return tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Cache-Control", "no-store")
            .header("Access-Control-Allow-Origin", "*")
            .header(
                "Content-Security-Policy",
                "default-src 'none'; img-src http://agpreview.localhost https://agpreview.localhost agpreview: data: blob:; style-src http://agpreview.localhost https://agpreview.localhost agpreview: 'unsafe-inline'; script-src http://agpreview.localhost https://agpreview.localhost agpreview: 'unsafe-inline'; font-src http://agpreview.localhost https://agpreview.localhost agpreview: data:; connect-src http://agpreview.localhost https://agpreview.localhost agpreview:;",
            )
            .body(session.entry_html.into_bytes())
            .unwrap();
    }

    let Ok(target) = state.ssh.resolve_target(&session.host).await else {
        return text_resp(404, "Preview host unavailable");
    };
    match diagnostics::read_preview_asset(
        &target,
        &session.base_dir,
        rel_clean,
        session.project.as_deref(),
    )
    .await
    {
        Ok((bytes, mime)) => tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", mime)
            .header("Cache-Control", "private, max-age=30")
            .header("Access-Control-Allow-Origin", "*")
            .body(bytes)
            .unwrap(),
        Err(err) => text_resp(404, &format!("Preview asset unavailable: {err}")),
    }
}

async fn serve_agplugin_request(
    app: &AppHandle,
    uri_host: Option<&str>,
    uri_path: &str,
) -> tauri::http::Response<Vec<u8>> {
    let Some(state) = app.try_state::<AppState>() else {
        return plugins::to_tauri_http_response(plugins::AssetResponse {
            status: 500,
            content_type: "text/plain; charset=utf-8",
            body: b"App state unavailable".to_vec(),
        });
    };
    let asset = plugins::resolve_plugin_asset(&state.plugins, uri_host, uri_path).await;
    plugins::to_tauri_http_response(asset)
}

#[tauri::command]
async fn plugin_list(
    state: State<'_, AppState>,
) -> CommandResult<Vec<plugins::InstalledPluginInfo>> {
    state.plugins.list_plugins().await.map_err(error)
}

#[tauri::command]
async fn plugin_inspect_package(
    state: State<'_, AppState>,
    package_path: String,
) -> CommandResult<plugins::PackagePreview> {
    state
        .plugins
        .inspect_package(Path::new(package_path.trim()))
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_install_package(
    state: State<'_, AppState>,
    package_path: String,
    granted_permissions: Option<Vec<String>>,
) -> CommandResult<plugins::InstalledPluginInfo> {
    state
        .plugins
        .install_package_with_options(
            Path::new(package_path.trim()),
            plugins::InstallOptions {
                trusted: false,
                expected_id: None,
                expected_version: None,
                granted_permissions,
                check_sibling_signature: true,
            },
        )
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_set_granted_permissions(
    state: State<'_, AppState>,
    plugin_id: String,
    granted_permissions: Vec<String>,
) -> CommandResult<plugins::InstalledPluginInfo> {
    state
        .plugins
        .set_granted_permissions(&plugin_id, granted_permissions)
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_get_registry_url(state: State<'_, AppState>) -> CommandResult<String> {
    state.plugins.get_registry_url().await.map_err(error)
}

#[tauri::command]
async fn plugin_set_registry_url(
    state: State<'_, AppState>,
    registry_url: Option<String>,
) -> CommandResult<String> {
    state
        .plugins
        .set_registry_url(registry_url)
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_fetch_registry(
    state: State<'_, AppState>,
    registry_url: Option<String>,
) -> CommandResult<plugins::PluginRegistryFetchResult> {
    plugins::fetch_plugin_registry(&state.plugins, registry_url.as_deref())
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_install_remote(
    state: State<'_, AppState>,
    request: plugins::RemotePluginInstallRequest,
) -> CommandResult<plugins::InstalledPluginInfo> {
    plugins::download_and_install_plugin(&state.plugins, request)
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_dev_mount(
    state: State<'_, AppState>,
    dir_path: String,
) -> CommandResult<plugins::InstalledPluginInfo> {
    state
        .plugins
        .dev_mount(Path::new(dir_path.trim()))
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_dev_unmount(
    state: State<'_, AppState>,
    plugin_id: String,
) -> CommandResult<()> {
    state.plugins.dev_unmount(&plugin_id).await.map_err(error)
}

#[tauri::command]
async fn plugin_enable(
    state: State<'_, AppState>,
    plugin_id: String,
) -> CommandResult<plugins::InstalledPluginInfo> {
    state
        .plugins
        .enable_plugin(&plugin_id)
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_disable(
    state: State<'_, AppState>,
    plugin_id: String,
) -> CommandResult<plugins::InstalledPluginInfo> {
    state
        .plugins
        .disable_plugin(&plugin_id)
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_uninstall(
    state: State<'_, AppState>,
    plugin_id: String,
) -> CommandResult<()> {
    state
        .plugins
        .uninstall_plugin(&plugin_id)
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_purge(state: State<'_, AppState>, plugin_id: String) -> CommandResult<()> {
    state.plugins.purge_plugin(&plugin_id).await.map_err(error)
}

#[tauri::command]
async fn plugin_get_settings(
    state: State<'_, AppState>,
    plugin_id: String,
) -> CommandResult<serde_json::Value> {
    state.plugins.get_settings(&plugin_id).await.map_err(error)
}

#[tauri::command]
async fn plugin_set_settings(
    state: State<'_, AppState>,
    plugin_id: String,
    patch: serde_json::Value,
) -> CommandResult<serde_json::Value> {
    state
        .plugins
        .set_settings(&plugin_id, patch)
        .await
        .map_err(error)
}

#[tauri::command]
async fn plugin_invoke_capability(
    state: State<'_, AppState>,
    plugin_id: String,
    capability: String,
    params: Option<serde_json::Value>,
) -> CommandResult<serde_json::Value> {
    Box::pin(async {
        let _auth =
            plugins::PermissionGuard::verify(&state.plugins, &plugin_id, &capability).await?;
        let params_val = params.unwrap_or_else(|| json!({}));
        match capability.as_str() {
            "storage.plugin" => {
                plugins::handle_storage_plugin(&state.plugins, &plugin_id, &params_val).await
            }
            "hosts.list" => {
                let hosts = state.ssh.list_targets().await?;
                Ok(serde_json::to_value(plugins::sanitize_hosts(&hosts))?)
            }
            "telemetry.read" => {
                let active_streams = state.active_streams.load(Ordering::SeqCst);
                let connected_host_count = state.hosts.lock().await.len();
                let summary = state
                    .plugins
                    .read_telemetry_summary(active_streams, connected_host_count);
                Ok(serde_json::to_value(summary)?)
            }
            plugins::CAPABILITY_BROWSER_OBSERVE => {
                let snap = state.browser.observe_snapshot().await;
                plugins::handle_browser_observe(snap)
            }
            other => bail!("Unsupported plugin capability '{other}'."),
        }
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn read_local_dropped_file(
    state: State<'_, AppState>,
    path: String,
) -> CommandResult<diagnostics::LocalDroppedFileData> {
    Box::pin(async {
        let requested = PathBuf::from(path.trim());
        let allowed = {
            let guard = state.dropped_paths.lock().unwrap();
            guard.iter().any(|p| p == &requested)
        };
        if !allowed {
            bail!("只允许读取刚刚拖入窗口的本地文件。");
        }
        diagnostics::read_local_dropped_file(requested).await
    })
    .await
    .map_err(error)
}

#[tauri::command]
fn get_active_stream_count(state: State<'_, AppState>) -> usize {
    state.active_streams.load(Ordering::SeqCst)
}

#[tauri::command]
fn claim_close_request(state: State<'_, AppState>) -> Option<CloseClaim> {
    state
        .close_request
        .claim(state.active_streams.load(Ordering::SeqCst))
}

#[tauri::command]
fn finish_close_request(
    state: State<'_, AppState>,
    request_token: String,
    claim_token: String,
) -> bool {
    state
        .close_request
        .resolve(&request_token, &claim_token, CloseRequestState::Idle)
}

#[tauri::command]
fn confirm_force_close(
    app: AppHandle,
    state: State<'_, AppState>,
    request_token: String,
    claim_token: String,
) -> CommandResult<()> {
    // Validate and enter Closing atomically, before allowing the native close/quit.
    if !state
        .close_request
        .resolve(&request_token, &claim_token, CloseRequestState::Closing)
    {
        return Err("退出请求的认领已失效，请重试。".to_owned());
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.destroy();
    }
    app.exit(0);
    Ok(())
}

pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn notify_close_request(app: &AppHandle) {
    // The event carries no authority. The frontend can claim after a missed wake-up.
    let _ = app.emit("app:close-requested", ());
}

fn request_app_quit(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        if app.get_webview_window("main").is_some() {
            if state.close_request.request(false) == CloseRequestAction::Notify {
                show_main_window(app);
                notify_close_request(app);
            }
            return;
        }
        if !state.close_request.exit_without_main_window() {
            return;
        }
    }
    app.exit(0);
}

#[cfg(target_os = "macos")]
const MENU_CLOSE_TAB_ID: &str = "menu_close_tab";
#[cfg(target_os = "macos")]
const MENU_CLOSE_WINDOW_ID: &str = "menu_close_window";
#[cfg(target_os = "macos")]
const MENU_CLOSE_WINDOW_WIN_ID: &str = "menu_close_window_win";
#[cfg(target_os = "macos")]
const MENU_SWITCH_ENV_ID: &str = "menu_switch_environment";
#[cfg(target_os = "macos")]
const MENU_SWITCH_LOCAL_ID: &str = "menu_switch_local_environment";

#[cfg(target_os = "macos")]
fn setup_macos_app_menu(app: &tauri::App) -> Result<()> {
    use tauri::menu::{
        AboutMetadata, HELP_SUBMENU_ID, Menu, MenuItem, PredefinedMenuItem, Submenu,
        WINDOW_SUBMENU_ID,
    };

    let pkg_info = app.package_info();
    let config = app.config();
    let app_title = config
        .product_name
        .clone()
        .unwrap_or_else(|| pkg_info.name.clone());
    let about_metadata = AboutMetadata {
        name: Some(app_title.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    let app_menu = Submenu::with_items(
        app,
        app_title,
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about_metadata))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    let switch_env_item =
        MenuItem::with_id(app, MENU_SWITCH_ENV_ID, "切换工作环境…", true, None::<&str>)?;
    let switch_local_item =
        MenuItem::with_id(app, MENU_SWITCH_LOCAL_ID, "切回本机工作区", true, None::<&str>)?;
    let close_tab_item =
        MenuItem::with_id(app, MENU_CLOSE_TAB_ID, "关闭标签页", true, Some("CmdOrCtrl+W"))?;
    let close_window_item = MenuItem::with_id(
        app,
        MENU_CLOSE_WINDOW_ID,
        "关闭窗口",
        true,
        Some("Shift+CmdOrCtrl+W"),
    )?;
    let file_menu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &switch_env_item,
            &switch_local_item,
            &PredefinedMenuItem::separator(app)?,
            &close_tab_item,
            &close_window_item,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app,
        "视图",
        true,
        &[&PredefinedMenuItem::fullscreen(app, None)?],
    )?;

    let window_close_item =
        MenuItem::with_id(app, MENU_CLOSE_WINDOW_WIN_ID, "关闭窗口", true, None::<&str>)?;
    let window_menu = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &window_close_item,
        ],
    )?;

    let help_menu = Submenu::with_id_and_items(app, HELP_SUBMENU_ID, "帮助", true, &[])?;

    let menu = Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &window_menu,
            &help_menu,
        ],
    )?;

    app.set_menu(menu)?;
    app.on_menu_event(|app, event| match event.id.as_ref() {
        MENU_SWITCH_ENV_ID => {
            let _ = app.emit("app:open-env-switcher", ());
        }
        MENU_SWITCH_LOCAL_ID => {
            let _ = app.emit("app:switch-to-local-env", ());
        }
        MENU_CLOSE_TAB_ID => {
            let _ = app.emit("app:close-active-tab", ());
        }
        MENU_CLOSE_WINDOW_ID | MENU_CLOSE_WINDOW_WIN_ID => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.close();
            }
        }
        _ => {}
    });
    Ok(())
}

fn setup_system_tray(app: &tauri::App) -> Result<bool> {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };
    let show_item = MenuItem::with_id(app, "tray_show", "显示主窗口", true, None::<&str>)?;
    let switch_env_item =
        MenuItem::with_id(app, "tray_switch_env", "切换工作环境…", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(
        app,
        "tray_quit",
        "退出 AntiCode",
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(app, &[&show_item, &switch_env_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("AntiCode")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray_show" => show_main_window(app),
            "tray_switch_env" => {
                show_main_window(app);
                let _ = app.emit("app:open-env-switcher", ());
            }
            "tray_quit" => request_app_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(true)
}

fn log_legacy_migration(kind: &str, migration: &ssh::ConfigMigrationReport) {
    if !migration.legacy_found || migration.already_migrated {
        return;
    }
    if migration.errors.is_empty() {
        logging::info(&format!(
            "migrated legacy {kind} dir: copied_files={} skipped_existing={} skipped_symlinks={}",
            migration.copied_files, migration.skipped_existing, migration.skipped_symlinks
        ));
    } else {
        logging::error(&format!(
            "legacy {kind} dir migration finished with {} error(s) (copied={} skipped={}): {}",
            migration.errors.len(),
            migration.copied_files,
            migration.skipped_existing,
            migration.errors.join("; ")
        ));
    }
}

const MAX_MOBILE_CASCADE_PROJECTS: usize = 256;

struct TauriMobileBackend {
    app: AppHandle,
    cascade_projects: Mutex<HashMap<(String, String), String>>,
}

async fn ensure_mobile_host_session(state: &AppState, host: &str) -> Result<Arc<HostSession>> {
    if let Ok(sess) = session(state, host).await {
        return Ok(sess);
    }
    let is_connecting = matches!(
        state.hosts.lock().await.get(host).map(|c| &c.phase),
        Some(ConnectionPhase::Connecting)
    );
    if !is_connecting {
        let mode = state
            .ssh
            .get_settings()
            .await
            .map(|s| s.effective_data_dir_mode(host))
            .unwrap_or_default();
        connect_host_internal(state, host, mode).await?;
    } else {
        for _ in 0..25 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if let Ok(sess) = session(state, host).await {
                return Ok(sess);
            }
        }
    }
    session(state, host).await
}

impl mobile_link::bridge::MobileHostBackend for TauriMobileBackend {
    fn list_projects(
        &self,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Vec<mobile_link::bridge::HostProjectRecord>>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let hosts = state.ssh.list_targets().await.unwrap_or_default();
            let settings = state.ssh.get_settings().await.unwrap_or_default();
            let projects_map = {
                let store = state.workspaces.lock().await;
                store.legacy_visible_projects_map(&settings)
            };
            let host_labels: HashMap<String, String> = hosts
                .iter()
                .map(|h| (h.alias.clone(), h.label.clone()))
                .collect();
            let mut records = Vec::new();
            for (host, paths) in projects_map {
                let host_label = host_labels
                    .get(&host)
                    .cloned()
                    .unwrap_or_else(|| host.clone());
                let pinned_list = settings.pinned_projects.get(&host);
                let aliases = settings.project_aliases.get(&host);
                for path in paths {
                    let alias = aliases
                        .and_then(|m| m.get(&path))
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let name = alias.unwrap_or_else(|| {
                        path.trim_end_matches(['/', '\\'])
                            .rsplit(['/', '\\'])
                            .next()
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&path)
                            .to_owned()
                    });
                    let pinned = pinned_list.is_some_and(|list| list.iter().any(|p| p == &path));
                    records.push(mobile_link::bridge::HostProjectRecord {
                        host: host.clone(),
                        host_label: host_label.clone(),
                        path,
                        name,
                        pinned,
                    });
                }
            }
            Ok(records)
        })
    }

    fn list_conversations(
        &self,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Vec<mobile_link::bridge::HostConversationRecord>>>
    {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let hosts = state.ssh.list_targets().await.unwrap_or_default();
            let settings = state.ssh.get_settings().await.unwrap_or_default();
            let visible_projects = {
                let store = state.workspaces.lock().await;
                store.legacy_visible_projects_map(&settings)
            };
            let mut hidden_btw_ids = if let Ok(dir) = btw_dir(&self.app).await {
                chat_ops::collect_all_btw_side_cascade_ids(&dir).await
            } else {
                std::collections::HashSet::new()
            };

            let open_sessions: Vec<(String, String, Arc<HostSession>)> = {
                let guard = state.hosts.lock().await;
                hosts
                    .iter()
                    .filter_map(|h| match guard.get(&h.alias).map(|c| &c.phase) {
                        Some(ConnectionPhase::Open(s))
                            if !s.remote.closed() && s.is_authorized() =>
                        {
                            Some((h.alias.clone(), h.label.clone(), Arc::clone(s)))
                        }
                        _ => None,
                    })
                    .collect()
            };

            let mut out = Vec::new();
            let mut covered_hosts = std::collections::HashSet::new();

            for (host, host_label, sess) in open_sessions {
                covered_hosts.insert(host.clone());
                let cache_key = conversation_cache_key(&host, sess.remote.app_data_dir());
                let cached = state
                    .conversations
                    .lock()
                    .await
                    .get(&cache_key)
                    .cloned()
                    .unwrap_or_default();
                let merged = sync_host_conversations(&self.app, &state, &host, &sess, None, false)
                    .await
                    .unwrap_or_else(|_| cached.clone());
                let ann_ids = sess.annotation_btw_ids.lock().await.clone();
                hidden_btw_ids.extend(ann_ids);
                let host_projects = visible_projects.get(&host);
                for summary in merged {
                    if hidden_btw_ids.contains(&summary.cascade_id) {
                        continue;
                    }
                    let project_path = summary
                        .workspace_paths
                        .first()
                        .cloned()
                        .or_else(|| host_projects.and_then(|v| v.first()).cloned())
                        .unwrap_or_default();
                    out.push(mobile_link::bridge::HostConversationRecord {
                        host: host.clone(),
                        host_label: host_label.clone(),
                        project_path,
                        summary,
                    });
                }
            }

            // Include cached conversations for hosts not currently connected
            let cache_guard = state.conversations.lock().await;
            for h in &hosts {
                if covered_hosts.contains(&h.alias) {
                    continue;
                }
                let data_dir = settings.effective_app_data_dir(&h.alias);
                let key = conversation_cache_key(&h.alias, data_dir);
                let Some(items) = cache_guard.get(&key) else {
                    continue;
                };
                let host_projects = visible_projects.get(&h.alias);
                for summary in items {
                    if hidden_btw_ids.contains(&summary.cascade_id) {
                        continue;
                    }
                    let project_path = summary
                        .workspace_paths
                        .first()
                        .cloned()
                        .or_else(|| host_projects.and_then(|v| v.first()).cloned())
                        .unwrap_or_default();
                    out.push(mobile_link::bridge::HostConversationRecord {
                        host: h.alias.clone(),
                        host_label: h.label.clone(),
                        project_path,
                        summary: summary.clone(),
                    });
                }
            }

            Ok(out)
        })
    }

    fn list_models(
        &self,
        host: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Vec<chat::Model>>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            let status = sess.remote.readiness_probe("GetUserStatus").await?;
            Ok(chat::models(&status))
        })
    }

    fn get_defaults(
        &self,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<mobile_link::bridge::HostDefaults>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let settings = state.ssh.get_settings().await?;
            Ok(mobile_link::bridge::HostDefaults {
                default_model: settings.default_model,
                default_effort: settings.default_effort,
                approval_policy: settings.approval_policy,
            })
        })
    }

    fn get_quota(
        &self,
        host: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<chat::UserQuotaSummary>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            chat::get_user_quota(&sess.remote).await
        })
    }

    fn fetch_trajectory(
        &self,
        host: String,
        cascade_id: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<mobile_link::bridge::RawTrajectorySnapshot>>
    {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            chat::fetch_raw_trajectory_snapshot(&sess.remote, &cascade_id).await
        })
    }

    fn get_diffs(
        &self,
        host: String,
        cascade_id: String,
        project_path: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Vec<chat::FileDiffItem>>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            chat::get_diffs(&sess.remote, &cascade_id, &project_path).await
        })
    }

    fn list_project_files(
        &self,
        host: String,
        project_path: String,
        limit: usize,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<(Vec<String>, bool)>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            state
                .file_candidates
                .list_file_paths(
                    &host,
                    &project_path,
                    limit,
                    state.ssh.resolve_target(&host),
                )
                .await
        })
    }

    fn list_project_folder(
        &self,
        host: String,
        project_path: String,
        rel_path: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<(Vec<String>, Vec<String>)>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            let entries = files::list(&sess.remote, &project_path, &rel_path).await?;
            let mut folders = Vec::new();
            let mut file_names = Vec::new();
            for entry in entries {
                if entry.directory {
                    folders.push(entry.name);
                } else {
                    file_names.push(entry.name);
                }
            }
            Ok((folders, file_names))
        })
    }

    fn read_project_file(
        &self,
        host: String,
        project_path: String,
        rel_path: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<mobile_link::bridge::ProjectFileRead>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            match files::read(&sess.remote, &project_path, &rel_path).await {
                Ok(text) => Ok(mobile_link::bridge::ProjectFileRead::Text(text)),
                Err(err) => {
                    let msg = err.to_string();
                    if msg == "notText" {
                        Ok(mobile_link::bridge::ProjectFileRead::Binary)
                    } else if msg == "fileTooLarge" {
                        Ok(mobile_link::bridge::ProjectFileRead::TooLarge(
                            2 * 1024 * 1024,
                        ))
                    } else {
                        Err(err)
                    }
                }
            }
        })
    }

    fn read_project_image(
        &self,
        host: String,
        project_path: String,
        rel_path: String,
        max_bytes: usize,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<mobile_link::bridge::ProjectImageRead>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            let mime = mobile_link::bridge::image_mime_for_path(&rel_path)
                .unwrap_or("application/octet-stream")
                .to_owned();
            match files::read_binary(&sess.remote, &project_path, &rel_path, max_bytes).await? {
                files::BinaryReadResult::Bytes(bytes) => {
                    Ok(mobile_link::bridge::ProjectImageRead::Data { mime, bytes })
                }
                files::BinaryReadResult::TooLarge(size) => {
                    Ok(mobile_link::bridge::ProjectImageRead::TooLarge(size))
                }
            }
        })
    }

    fn undo_diffs(
        &self,
        host: String,
        cascade_id: String,
        project_path: String,
        paths: Option<Vec<String>>,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            let _mutation = sess.file_mutations.lock().await;
            let all_diffs = chat::get_diffs(&sess.remote, &cascade_id, &project_path).await?;
            let selected: Vec<chat::ReviewedDiff> = all_diffs
                .iter()
                .filter(|d| match &paths {
                    None => true,
                    Some(target_paths) => {
                        let rel = mobile_link::bridge::relative_to_project(&project_path, &d.path);
                        target_paths.iter().any(|p| p == &rel)
                    }
                })
                .map(chat::ReviewedDiff::from_file_diff)
                .collect();
            if selected.is_empty() {
                return Ok(());
            }
            chat::discard_diff(&sess.remote, &cascade_id, &project_path, selected).await
        })
    }

    fn start_conversation(
        &self,
        host: String,
        project_path: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<String>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            let effective = if project_path == "standalone" {
                ""
            } else {
                project_path.as_str()
            };
            let cascade_id = chat::start(&sess.remote, effective).await?;
            if !effective.trim().is_empty() {
                let mut map = self.cascade_projects.lock().await;
                if map.len() >= MAX_MOBILE_CASCADE_PROJECTS {
                    map.clear();
                }
                map.insert((host, cascade_id.clone()), effective.trim().to_owned());
            }
            Ok(cascade_id)
        })
    }

    fn dispatch_message(
        &self,
        host: String,
        cascade_id: String,
        model: String,
        text: String,
        mut opts: chat_ops::SendOptions,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            if opts.response_language.is_none() {
                opts.response_language = configured_response_language(&state).await;
            }
            let trimmed_text = text.trim();
            if trimmed_text == "/swarm"
                || trimmed_text.starts_with("/swarm ")
                || trimmed_text.starts_with("/swarm\n")
                || trimmed_text.starts_with("/swarm\r\n")
            {
                let mut uris: Vec<String> = Vec::new();
                if let Some(path) = self
                    .cascade_projects
                    .lock()
                    .await
                    .get(&(host.clone(), cascade_id.clone()))
                    .cloned()
                    && !path.is_empty()
                    && let Ok(built) = chat::build_workspace_uris(&[path])
                {
                    uris.extend(built);
                }
                if uris.is_empty()
                    && let Ok(meta) = sess
                        .remote
                        .unary("GetCascadeTrajectory", json!({"cascadeId": &cascade_id}))
                        .await
                {
                    uris.extend(chat::collect_workspace_uris(&meta));
                }
                if uris.is_empty() {
                    let cache_key = conversation_cache_key(&host, sess.remote.app_data_dir());
                    let paths = state
                        .conversations
                        .lock()
                        .await
                        .get(&cache_key)
                        .and_then(|list| {
                            list.iter()
                                .find(|c| c.cascade_id == cascade_id)
                                .map(|c| c.workspace_paths.clone())
                        })
                        .unwrap_or_default();
                    if !paths.is_empty()
                        && let Ok(built) = chat::build_workspace_uris(&paths)
                    {
                        uris.extend(built);
                    }
                }
                let mut seen = std::collections::HashSet::new();
                for uri in uris {
                    if seen.insert(uri.clone()) {
                        sess.remote
                            .unary("AddTrackedWorkspace", json!({"workspace": uri}))
                            .await?;
                    }
                }
            }
            chat::dispatch_message(&sess.remote, &cascade_id, &model, text, opts).await
        })
    }

    fn cancel_conversation(
        &self,
        host: String,
        cascade_id: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            chat::cancel(&sess.remote, &cascade_id).await
        })
    }

    fn respond_approval(
        &self,
        host: String,
        cascade_id: String,
        response: chat::ApprovalResponse,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            chat::respond_approval(&sess.remote, &cascade_id, response).await
        })
    }

    fn update_conversation(
        &self,
        host: String,
        cascade_id: String,
        input: chat::UpdateConversationInput,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            chat::update_conversation(&sess.remote, &cascade_id, &input).await?;
            Ok(())
        })
    }

    fn delete_conversation(
        &self,
        host: String,
        cascade_id: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            chat::delete_conversation(&sess.remote, &cascade_id).await
        })
    }

    fn pin_project(
        &self,
        host: String,
        project_path: String,
        pinned: bool,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let mut settings = state.ssh.get_settings().await?;
            let list = settings.pinned_projects.entry(host).or_default();
            if pinned {
                if !list.iter().any(|p| p == &project_path) {
                    list.push(project_path);
                }
            } else {
                list.retain(|p| p != &project_path);
            }
            state.ssh.save_settings(settings).await?;
            Ok(())
        })
    }

    fn fetch_swarm_view(
        &self,
        host: String,
        cascade_id: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Option<mobile_link::bridge::MobileSwarmView>>>
    {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            let Some(snapshot) = swarm::mobile_snapshot(&sess.remote, &cascade_id).await? else {
                return Ok(None);
            };
            Ok(Some(mobile_link::bridge::MobileSwarmView {
                snapshot,
                worker_steps: HashMap::new(),
            }))
        })
    }

    fn fetch_swarm_worker_steps(
        &self,
        host: String,
        cascade_id: String,
        member_id: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Vec<serde_json::Value>>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            swarm::worker_raw_steps(&sess.remote, &cascade_id, &member_id).await
        })
    }

    fn stop_swarm_member(
        &self,
        host: String,
        cascade_id: String,
        member_ref: String,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let sess = ensure_mobile_host_session(&state, &host).await?;
            swarm::stop_mobile_member(&sess.remote, &cascade_id, &member_ref).await
        })
    }

    fn list_extensions(
        &self,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Vec<mobile_link::bridge::MobileExtensionRecord>>>
    {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            let settings = state.ssh.get_settings().await.unwrap_or_default();
            let mut out = Vec::new();
            let mut seen_keys: std::collections::HashSet<(String, String, String, String)> =
                std::collections::HashSet::new();

            let mut push_unique = |rec: mobile_link::bridge::MobileExtensionRecord| {
                let key = (
                    rec.kind.clone(),
                    rec.scope.clone(),
                    rec.project.clone().unwrap_or_default(),
                    rec.name.to_ascii_lowercase(),
                );
                if seen_keys.insert(key) {
                    out.push(rec);
                }
            };

            if let Ok(local_target) = state.ssh.resolve_target("local").await {
                let data_dir_name = settings.effective_app_data_dir("local");
                if let Ok(inv) = diagnostics::list_customizations(&local_target, data_dir_name).await
                {
                    for s in inv.skills {
                        push_unique(mobile_link::bridge::MobileExtensionRecord {
                            kind: "skill".to_owned(),
                            scope: "user".to_owned(),
                            name: s.name,
                            description: s.description,
                            project: None,
                            enabled: Some(s.enabled),
                        });
                    }
                    for m in inv.mcp_servers {
                        let desc = if !m.status_note.trim().is_empty() {
                            m.status_note
                        } else if m.args.is_empty() {
                            m.command
                        } else {
                            format!("{} {}", m.command, m.args.join(" "))
                        };
                        push_unique(mobile_link::bridge::MobileExtensionRecord {
                            kind: "mcp".to_owned(),
                            scope: "user".to_owned(),
                            name: m.name,
                            description: desc,
                            project: None,
                            enabled: Some(m.enabled),
                        });
                    }
                    for p in inv.plugins {
                        push_unique(mobile_link::bridge::MobileExtensionRecord {
                            kind: "plugin".to_owned(),
                            scope: "user".to_owned(),
                            name: p.name,
                            description: p.description,
                            project: None,
                            enabled: Some(p.enabled),
                        });
                    }
                }
            }

            if let Ok(installed) = state.plugins.list_plugins().await {
                for p in installed {
                    let name = if p.name.trim().is_empty() {
                        p.id.clone()
                    } else {
                        p.name.clone()
                    };
                    let desc = p.description.unwrap_or_default();
                    push_unique(mobile_link::bridge::MobileExtensionRecord {
                        kind: "plugin".to_owned(),
                        scope: "user".to_owned(),
                        name,
                        description: desc,
                        project: None,
                        enabled: Some(p.status == plugins::PluginStatus::Enabled),
                    });
                }
            }

            // Scan workspace-scoped skills (`.agents/skills/*/SKILL.md` & `.claude/skills/*/SKILL.md`)
            let local_projects = {
                let store = state.workspaces.lock().await;
                store
                    .legacy_visible_projects_map(&settings)
                    .remove("local")
                    .unwrap_or_default()
            };
            if !local_projects.is_empty() {
                let project_skills = tokio::task::spawn_blocking(move || {
                    scan_local_project_skills(&local_projects)
                })
                .await
                .unwrap_or_default();
                for rec in project_skills {
                    push_unique(rec);
                }
            }

            Ok(out)
        })
    }

    fn read_media_image(
        &self,
        host: String,
        path_or_uri: String,
        max_bytes: usize,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Option<mobile_link::bridge::MediaImageBytes>>> {
        Box::pin(async move {
            let raw_path = path_or_uri.trim();
            if raw_path.is_empty() || raw_path.chars().any(char::is_control) {
                return Ok(None);
            }
            let normalized_path = if raw_path.starts_with("file://") {
                chat::workspace_path_from_uri(raw_path)
                    .unwrap_or_else(|| raw_path.trim_start_matches("file://").to_owned())
            } else {
                raw_path.to_owned()
            };
            if normalized_path.split(['/', '\\']).any(|seg| seg == "..") {
                return Ok(None);
            }
            let Some(mime) = mobile_link::bridge::image_mime_for_path(&normalized_path) else {
                return Ok(None);
            };
            if host == "local" || host.is_empty() {
                let meta = match tokio::fs::metadata(&normalized_path).await {
                    Ok(m) if m.is_file() && m.len() <= max_bytes as u64 => m,
                    _ => return Ok(None),
                };
                if meta.len() == 0 {
                    return Ok(None);
                }
                let bytes = match tokio::fs::read(&normalized_path).await {
                    Ok(b) if !b.is_empty() && b.len() <= max_bytes => b,
                    _ => return Ok(None),
                };
                return Ok(Some((mime.to_owned(), bytes)));
            }

            let state = self.app.state::<AppState>();
            let Ok(sess) = ensure_mobile_host_session(&state, &host).await else {
                return Ok(None);
            };
            let uri = if raw_path.starts_with("file://") {
                raw_path.to_owned()
            } else if let Ok(u) = chat::workspace_uri(&normalized_path) {
                u
            } else {
                return Ok(None);
            };
            let Ok(stat) = sess.remote.unary("StatUri", json!({ "uri": uri })).await else {
                return Ok(None);
            };
            let size = stat["size"]
                .as_u64()
                .or_else(|| stat["size"].as_str()?.parse().ok())
                .unwrap_or_default();
            if size == 0 || size > max_bytes as u64 {
                return Ok(None);
            }
            let Ok(res) = sess.remote.unary("ReadFile", json!({ "uri": uri })).await else {
                return Ok(None);
            };
            let content = res["content"].as_str().unwrap_or_default();
            use base64::Engine as _;
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(content) else {
                return Ok(None);
            };
            if bytes.is_empty() || bytes.len() > max_bytes {
                return Ok(None);
            }
            Ok(Some((mime.to_owned(), bytes)))
        })
    }

    fn browser_screen_status(&self) -> mobile_link::bridge::BoxFuture<'_, Result<serde_json::Value>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            Ok(state.browser.mobile_screen_status().await)
        })
    }

    fn browser_screen_subscribe(
        &self,
        tab_id: Option<String>,
        max_width: u16,
        max_fps: u8,
        quality: u8,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<Option<mobile_link::bridge::MobileScreenStreamHandle>>>
    {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            state
                .browser
                .mobile_screen_subscribe(tab_id, max_width, max_fps, quality)
                .await
        })
    }

    fn browser_screen_input(
        &self,
        payload: serde_json::Value,
    ) -> mobile_link::bridge::BoxFuture<'_, Result<serde_json::Value>> {
        Box::pin(async move {
            let state = self.app.state::<AppState>();
            state.browser.mobile_screen_input(payload).await
        })
    }
}

fn parse_skill_md_frontmatter(raw: &str, fallback_name: &str) -> (String, String) {
    let mut name = fallback_name.to_owned();
    let mut desc = String::new();
    let normalized = raw.replace("\r\n", "\n");
    if let Some(after_open) = normalized.strip_prefix("---\n")
        && let Some(end_idx) = after_open.find("\n---")
    {
        let frontmatter = &after_open[..end_idx];
        let mut reading_desc = false;
        let mut desc_lines: Vec<String> = Vec::new();
        for line in frontmatter.lines() {
            let trimmed = line.trim();
            if reading_desc {
                if line.starts_with(' ') || line.starts_with('\t') {
                    if !trimmed.is_empty() {
                        desc_lines.push(trimmed.to_owned());
                    }
                    continue;
                } else {
                    reading_desc = false;
                }
            }
            if let Some(v) = trimmed.strip_prefix("name:") {
                let clean = v.trim().trim_matches(['"', '\'']).trim();
                if !clean.is_empty() {
                    name = clean.to_owned();
                }
            } else if let Some(v) = trimmed.strip_prefix("description:") {
                let clean = v.trim();
                if clean == ">" || clean == "|" || clean == ">-" || clean == "|-" {
                    reading_desc = true;
                } else {
                    desc = clean.trim_matches(['"', '\'']).trim().to_owned();
                }
            }
        }
        if desc.is_empty() && !desc_lines.is_empty() {
            desc = desc_lines.join(" ");
        }
    }
    if desc.chars().count() > 180 {
        let mut truncated: String = desc.chars().take(180).collect();
        truncated.push('…');
        desc = truncated;
    }
    (name, desc)
}

fn scan_local_project_skills(
    project_paths: &[String],
) -> Vec<mobile_link::bridge::MobileExtensionRecord> {
    let mut out = Vec::new();
    for proj in project_paths {
        let project_id = mobile_link::bridge::format_mobile_project_id("local", "local", proj);
        for rel_dir in [".agents/skills", ".claude/skills"] {
            let skills_root = std::path::Path::new(proj).join(rel_dir);
            let Ok(entries) = std::fs::read_dir(&skills_root) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let skill_md = path.join("SKILL.md");
                let Ok(raw) = std::fs::read_to_string(&skill_md) else {
                    continue;
                };
                let fallback = entry.file_name().to_string_lossy().into_owned();
                let (name, description) = parse_skill_md_frontmatter(&raw, &fallback);
                out.push(mobile_link::bridge::MobileExtensionRecord {
                    kind: "skill".to_owned(),
                    scope: "project".to_owned(),
                    name,
                    description,
                    project: Some(project_id.clone()),
                    enabled: Some(true),
                });
            }
        }
    }
    out
}

#[tauri::command]
async fn mobile_link_status(
    state: State<'_, AppState>,
) -> CommandResult<mobile_link::MobileLinkStatus> {
    state.mobile_link.status().await.map_err(error)
}

#[tauri::command]
async fn mobile_link_update_config(
    state: State<'_, AppState>,
    config: mobile_link::pairing::MobileLinkConfig,
) -> CommandResult<mobile_link::MobileLinkStatus> {
    state
        .mobile_link
        .update_config(config)
        .await
        .map_err(error)
}

#[tauri::command]
async fn mobile_link_start_pairing(
    state: State<'_, AppState>,
) -> CommandResult<mobile_link::MobileLinkStatus> {
    state.mobile_link.start_pairing().await.map_err(error)
}

#[tauri::command]
async fn mobile_link_cancel_pairing(
    state: State<'_, AppState>,
) -> CommandResult<mobile_link::MobileLinkStatus> {
    state.mobile_link.cancel_pairing().await.map_err(error)
}

#[tauri::command]
async fn mobile_link_resolve_pairing(
    state: State<'_, AppState>,
    approve: bool,
) -> CommandResult<mobile_link::MobileLinkStatus> {
    state
        .mobile_link
        .resolve_pending_pairing(approve)
        .await
        .map_err(error)
}

#[tauri::command]
async fn mobile_link_unpair(
    state: State<'_, AppState>,
    phone_id: String,
) -> CommandResult<mobile_link::MobileLinkStatus> {
    state
        .mobile_link
        .unpair_phone(&phone_id)
        .await
        .map_err(error)
}

#[tauri::command]
async fn open_baocode_url(app: AppHandle, url: Option<String>) -> CommandResult<()> {
    let safe_url = mobile_link::pairing::sanitize_baocode_url(url.as_deref());
    app.opener()
        .open_url(safe_url, None::<&str>)
        .map_err(|err| error(anyhow::Error::from(err)))
}

#[tauri::command]
async fn remote_workspace_status(
    state: State<'_, AppState>,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state.remote_workspace.status().await.map_err(error)
}

#[tauri::command]
async fn remote_workspace_update_host_config(
    state: State<'_, AppState>,
    config: remote_workspace::store::RemoteHostConfig,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    let status = state
        .remote_workspace
        .update_host_config(config)
        .await
        .map_err(error)?;
    if status.listen_port > 0 {
        state.browser.block_local_port(status.listen_port);
    }
    Ok(status)
}

#[tauri::command]
async fn remote_workspace_create_invite(
    state: State<'_, AppState>,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state
        .remote_workspace
        .create_pairing_invite()
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_cancel_invite(
    state: State<'_, AppState>,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state
        .remote_workspace
        .cancel_pairing_invite()
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_revoke_client(
    state: State<'_, AppState>,
    client_id: String,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state
        .remote_workspace
        .revoke_client(&client_id)
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_disconnect_client(
    state: State<'_, AppState>,
    client_id: Option<String>,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state
        .remote_workspace
        .disconnect_client(client_id.as_deref())
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_connect(
    state: State<'_, AppState>,
    input: remote_workspace::RemoteConnectInput,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state
        .remote_workspace
        .connect_remote(input)
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_disconnect(
    state: State<'_, AppState>,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state.remote_workspace.disconnect_remote().await;
    state.remote_workspace.status().await.map_err(error)
}

#[tauri::command]
async fn remote_workspace_remove_profile(
    state: State<'_, AppState>,
    profile_id: String,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state
        .remote_workspace
        .remove_saved_profile(&profile_id)
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_update_startup_prefs(
    state: State<'_, AppState>,
    startup_mode: Option<remote_workspace::store::RemoteStartupMode>,
    last_target: Option<String>,
) -> CommandResult<remote_workspace::RemoteWorkspaceStatus> {
    state
        .remote_workspace
        .update_startup_preferences(startup_mode, last_target)
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_proxy_invoke(
    state: State<'_, AppState>,
    command: String,
    args: serde_json::Value,
) -> CommandResult<serde_json::Value> {
    if command == "browser_stream_unsubscribe"
        && let Some(stream_id) = args
            .get("streamId")
            .and_then(serde_json::Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
    {
        state
            .remote_workspace
            .unregister_remote_media_stream(stream_id)
            .await;
    }
    state
        .remote_workspace
        .invoke_remote(command, args, None)
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_proxy_stream(
    state: State<'_, AppState>,
    command: String,
    args: serde_json::Value,
    on_chunk: Channel<serde_json::Value>,
) -> CommandResult<serde_json::Value> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
    tokio::spawn(async move {
        while let Some(payload) = rx.recv().await {
            if on_chunk.send(payload).is_err() {
                break;
            }
        }
    });
    state
        .remote_workspace
        .invoke_remote(command, args, Some(tx))
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_get_handoff_snapshot(
    state: State<'_, AppState>,
) -> CommandResult<Option<remote_workspace::protocol::WorkspaceHandoffSnapshot>> {
    state
        .remote_workspace
        .get_handoff_snapshot()
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_save_handoff_snapshot(
    state: State<'_, AppState>,
    snapshot: remote_workspace::protocol::WorkspaceHandoffSnapshot,
) -> CommandResult<()> {
    state
        .remote_workspace
        .save_handoff_snapshot(snapshot)
        .await
        .map_err(error)
}

#[tauri::command]
async fn open_external_url(app: AppHandle, url: String) -> CommandResult<()> {
    let trimmed = url.trim();
    let parsed = url::Url::parse(trimmed)
        .map_err(|err| format!("无效的外部链接：{err}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("安全策略仅允许打开 http:// 或 https:// 链接（拒绝 '{}://'）。", parsed.scheme()));
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|err| error(anyhow::Error::from(err)))
}

#[tauri::command]
async fn remote_workspace_proxy_binary_stream(
    state: State<'_, AppState>,
    command: String,
    args: serde_json::Value,
    on_frame: Channel<tauri::ipc::InvokeResponseBody>,
) -> CommandResult<serde_json::Value> {
    let res = state
        .remote_workspace
        .invoke_remote(command, args, None)
        .await
        .map_err(error)?;
    if let Some(stream_id) = res
        .get("streamId")
        .and_then(serde_json::Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
    {
        let slot = state
            .remote_workspace
            .register_remote_media_stream(stream_id)
            .await
            .map_err(error)?;
        let rw = Arc::clone(&state.remote_workspace);
        tokio::spawn(async move {
            while let Some(raw) = slot.take_next().await {
                if on_frame.send(tauri::ipc::InvokeResponseBody::Raw(raw)).is_err() {
                    break;
                }
            }
            rw.unregister_remote_media_stream(stream_id).await;
        });
    }
    Ok(res)
}

#[tauri::command]
async fn remote_workspace_send_binary(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> CommandResult<()> {
    let raw = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.to_vec(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("remote_workspace_send_binary requires raw binary payload".to_owned());
        }
    };
    state
        .remote_workspace
        .send_remote_binary_raw(raw)
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_tcp_forward_open(
    state: State<'_, AppState>,
    remote_port: u16,
) -> CommandResult<remote_workspace::RemoteTcpForwardView> {
    state
        .remote_workspace
        .open_tcp_forward(remote_port)
        .await
        .map_err(error)
}

#[tauri::command]
async fn remote_workspace_tcp_forward_stop(
    state: State<'_, AppState>,
    remote_port: u16,
) -> CommandResult<()> {
    state
        .remote_workspace
        .stop_tcp_forward(remote_port)
        .await
        .map_err(error)
}

// ---------------------------------------------------------------------------
// Built-in Browser Subsystem Commands
// ---------------------------------------------------------------------------

async fn sync_reply_suggestions_for_connected_hosts(state: &AppState, settings: &ssh::AppSettings) {
    let enabled = browser::tunnel::should_enable_managed_reply_suggestions(
        settings.show_reply_suggestions,
        &settings.reply_suggestion_source,
    );
    let connected: Vec<(String, String)> = {
        let hosts = state.hosts.lock().await;
        hosts
            .iter()
            .filter_map(|(alias, conn)| match &conn.phase {
                ConnectionPhase::Open(sess) if !sess.remote.closed() => {
                    Some((alias.clone(), sess.remote.app_data_dir().to_owned()))
                }
                _ => None,
            })
            .collect()
    };

    let mut synced_local = false;
    for (alias, data_dir) in connected {
        if alias == ssh::LOCAL_ALIAS {
            synced_local = true;
        }
        if let Ok(target) = state.ssh.resolve_target(&alias).await
            && let Err(err) = state
                .browser
                .sync_reply_suggestions_for_host(&target, &data_dir, enabled)
                .await
        {
            logging::info(&format!(
                "managed reply suggestions sync skipped for host={alias}: {err:#}"
            ));
        }
    }

    if !synced_local
        && let Ok(local_target) = state.ssh.resolve_target(ssh::LOCAL_ALIAS).await
        && let Err(err) = state
            .browser
            .sync_reply_suggestions_for_host(&local_target, "antigravity", enabled)
            .await
    {
        logging::info(&format!(
            "managed reply suggestions local sync skipped: {err:#}"
        ));
    }
}

async fn register_browser_mcp_for_connected_hosts(state: &AppState) {
    if !state.browser.is_runtime_available().await {
        return;
    }
    let connected: Vec<(String, Arc<HostSession>)> = {
        let hosts = state.hosts.lock().await;
        hosts
            .iter()
            .filter_map(|(alias, conn)| match &conn.phase {
                ConnectionPhase::Open(sess) if !sess.remote.closed() => {
                    Some((alias.clone(), Arc::clone(sess)))
                }
                _ => None,
            })
            .collect()
    };
    for (alias, sess) in connected {
        if let Ok(target) = state.ssh.resolve_target(&alias).await
            && let Err(err) = state
                .browser
                .maybe_register_mcp_for_host(&target, &sess.remote)
                .await
        {
            logging::info(&format!(
                "browser MCP registration failed after runtime activation for host={alias}: {err:#}"
            ));
        }
    }
}

#[tauri::command]
async fn browser_engine_status(
    state: State<'_, AppState>,
) -> CommandResult<browser::BrowserEngineStatus> {
    let status = state.browser.engine_status().await;
    if status.native_supported && status.mode == browser::BrowserEngineMode::Native {
        register_browser_mcp_for_connected_hosts(&state).await;
    }
    Ok(status)
}

#[tauri::command]
async fn browser_engine_set(
    state: State<'_, AppState>,
    mode: String,
) -> CommandResult<browser::BrowserEngineStatus> {
    let parsed = browser::BrowserEngineMode::from_str_lossy(&mode);
    state.browser.set_engine_mode(parsed);
    {
        let _guard = state.draft_storage.lock().await;
        if let Ok(mut settings) = state.ssh.get_settings().await {
            let normalized = parsed.as_str().to_owned();
            if settings.browser_engine_mode != normalized {
                settings.browser_engine_mode = normalized;
                if let Err(err) = state.ssh.save_settings(settings).await {
                    logging::info(&format!(
                        "failed persisting browser_engine_mode={}: {err:#}",
                        parsed.as_str()
                    ));
                }
            }
        }
    }
    let status = state.browser.engine_status().await;
    state.browser.emit_engine_changed(&status);
    if status.native_supported || status.chrome_installed {
        register_browser_mcp_for_connected_hosts(&state).await;
    }
    Ok(status)
}

#[tauri::command]
async fn browser_native_sync_bounds(
    state: State<'_, AppState>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> CommandResult<()> {
    state.browser.native_sync_bounds(
        browser::NativeBounds {
            x,
            y,
            width,
            height,
        },
        visible,
    );
    Ok(())
}

#[tauri::command]
async fn browser_native_open_devtools(
    state: State<'_, AppState>,
    tab_id: Option<String>,
) -> CommandResult<()> {
    state
        .browser
        .native_open_devtools(tab_id.as_deref())
        .map_err(error)
}

#[tauri::command]
async fn browser_runtime_status(
    state: State<'_, AppState>,
) -> CommandResult<browser::BrowserRuntimeStatus> {
    state.browser.runtime_status().await.map_err(error)
}

#[tauri::command]
async fn browser_runtime_install(
    state: State<'_, AppState>,
    mirror_mode: Option<String>,
    on_progress: Channel<browser::BrowserInstallProgress>,
) -> CommandResult<browser::BrowserRuntimeStatus> {
    let status = state
        .browser
        .runtime_install(mirror_mode, move |progress| {
            let _ = on_progress.send(progress);
        })
        .await
        .map_err(error)?;
    if status.installed {
        register_browser_mcp_for_connected_hosts(&state).await;
    }
    Ok(status)
}

#[tauri::command]
async fn browser_runtime_cancel_install(state: State<'_, AppState>) -> CommandResult<bool> {
    Ok(state.browser.runtime_cancel_install())
}

#[tauri::command]
async fn browser_runtime_set_custom_path(
    state: State<'_, AppState>,
    path: Option<String>,
) -> CommandResult<browser::BrowserRuntimeStatus> {
    let status = state
        .browser
        .runtime_set_custom_path(path)
        .await
        .map_err(error)?;
    if status.installed {
        register_browser_mcp_for_connected_hosts(&state).await;
    }
    Ok(status)
}

#[tauri::command]
async fn browser_profile_clear(
    state: State<'_, AppState>,
    mode: String,
) -> CommandResult<browser::ProfileClearResult> {
    state.browser.profile_clear(&mode).await.map_err(error)
}

fn resolve_browser_engine_override(
    browser: &browser::BrowserManager,
    engine: Option<&str>,
) -> browser::BrowserEngineMode {
    match engine.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => browser::BrowserEngineMode::from_str_lossy(raw),
        None => browser.engine_mode(),
    }
}

#[tauri::command]
async fn browser_session_set(
    state: State<'_, AppState>,
    session_key: String,
    engine: Option<String>,
) -> CommandResult<browser::BrowserTabListView> {
    match engine.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Ok(state.browser.set_active_session_for_engine(
            browser::BrowserEngineMode::from_str_lossy(raw),
            &session_key,
        )),
        None => Ok(state.browser.set_active_session(&session_key)),
    }
}

#[tauri::command]
async fn browser_session_migrate(
    state: State<'_, AppState>,
    from_session_key: String,
    to_session_key: String,
    engine: Option<String>,
) -> CommandResult<browser::BrowserTabListView> {
    let target_engine = resolve_browser_engine_override(&state.browser, engine.as_deref());
    Ok(state.browser.migrate_session_for_engine(
        target_engine,
        &from_session_key,
        &to_session_key,
    ))
}

#[tauri::command]
async fn browser_tab_list(
    state: State<'_, AppState>,
    session_key: Option<String>,
    engine: Option<String>,
) -> CommandResult<browser::BrowserTabListView> {
    let target_engine = resolve_browser_engine_override(&state.browser, engine.as_deref());
    Ok(state
        .browser
        .list_tabs_for_engine(target_engine, session_key.as_deref()))
}

#[tauri::command]
async fn browser_tab_create(
    state: State<'_, AppState>,
    url: Option<String>,
    viewport: Option<browser::TabViewportInput>,
    session_key: Option<String>,
    engine: Option<String>,
) -> CommandResult<browser::BrowserTabView> {
    let target_engine = resolve_browser_engine_override(&state.browser, engine.as_deref());
    let tab = state
        .browser
        .create_tab_for_engine(target_engine, url, viewport, session_key)
        .await
        .map_err(error)?;
    register_browser_mcp_for_connected_hosts(&state).await;
    Ok(tab)
}

#[tauri::command]
async fn browser_tab_close(state: State<'_, AppState>, tab_id: String) -> CommandResult<()> {
    state.browser.close_tab(&tab_id).await.map_err(error)
}

#[tauri::command]
async fn browser_tab_activate(
    state: State<'_, AppState>,
    tab_id: String,
) -> CommandResult<browser::BrowserTabView> {
    state.browser.activate_tab(&tab_id).await.map_err(error)
}

#[tauri::command]
async fn browser_tab_navigate(
    state: State<'_, AppState>,
    tab_id: String,
    action: String,
    url: Option<String>,
) -> CommandResult<browser::BrowserTabView> {
    state
        .browser
        .navigate_tab(&tab_id, &action, url, "local-desktop")
        .await
        .map_err(error)
}

#[tauri::command]
async fn browser_tab_resize(
    state: State<'_, AppState>,
    tab_id: String,
    width: u32,
    height: u32,
    dpr: f64,
    mobile: Option<bool>,
) -> CommandResult<browser::BrowserTabView> {
    state
        .browser
        .resize_tab(&tab_id, width, height, dpr, mobile.unwrap_or(false))
        .await
        .map_err(error)
}

#[tauri::command]
async fn browser_stream_subscribe(
    state: State<'_, AppState>,
    tab_id: String,
    quality_preset: Option<String>,
    on_frame: Channel<tauri::ipc::InvokeResponseBody>,
) -> CommandResult<browser::BrowserStreamSubscribeResult> {
    let (info, slot) = state
        .browser
        .subscribe_local_stream(&tab_id, quality_preset.as_deref())
        .await
        .map_err(error)?;
    let stream_id = info.stream_id;
    let browser_mgr = Arc::clone(&state.browser);
    tokio::spawn(async move {
        while let Some(pkt) = slot.take_next().await {
            if on_frame
                .send(tauri::ipc::InvokeResponseBody::Raw(pkt.encode()))
                .is_err()
            {
                break;
            }
        }
        browser_mgr.unsubscribe_stream(stream_id).await;
    });
    Ok(browser::BrowserStreamSubscribeResult { stream_id })
}

#[tauri::command]
async fn browser_stream_unsubscribe(
    state: State<'_, AppState>,
    stream_id: u32,
) -> CommandResult<()> {
    state.browser.unsubscribe_stream(stream_id).await;
    Ok(())
}

#[tauri::command]
async fn browser_binary_input(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> CommandResult<()> {
    let raw = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes,
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("browser_binary_input requires raw binary payload".to_owned());
        }
    };
    state
        .browser
        .handle_local_binary_input(raw)
        .await
        .map_err(error)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn browser_input_mouse(
    state: State<'_, AppState>,
    tab_id: String,
    event_type: String,
    button: String,
    _buttons: Option<u8>,
    click_count: Option<i32>,
    modifiers: Option<i32>,
    x: f64,
    y: f64,
) -> CommandResult<()> {
    state
        .browser
        .dispatch_mouse_input(
            &tab_id,
            "local-desktop",
            browser::MouseDispatchInput {
                event_type,
                x,
                y,
                button,
                click_count: click_count.unwrap_or(1),
                modifiers: modifiers.unwrap_or(0),
            },
        )
        .await
        .map_err(error)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn browser_input_key(
    state: State<'_, AppState>,
    tab_id: String,
    event_type: String,
    key: String,
    code: String,
    windows_virtual_key_code: Option<i32>,
    modifiers: Option<i32>,
    text: Option<String>,
    semantic_command: Option<String>,
) -> CommandResult<()> {
    state
        .browser
        .dispatch_key_input(
            &tab_id,
            "local-desktop",
            browser::KeyDispatchInput {
                event_type,
                key,
                code,
                text,
                windows_virtual_key_code,
                modifiers: modifiers.unwrap_or(0),
                semantic_command,
            },
        )
        .await
        .map_err(error)
}

#[tauri::command]
async fn browser_input_ime_insert(
    state: State<'_, AppState>,
    tab_id: String,
    text: String,
) -> CommandResult<()> {
    state
        .browser
        .insert_ime_text(&tab_id, "local-desktop", &text)
        .await
        .map_err(error)
}

#[tauri::command]
async fn browser_input_clipboard(
    state: State<'_, AppState>,
    tab_id: String,
    op: String,
    text: Option<String>,
) -> CommandResult<browser::BrowserClipboardResult> {
    state
        .browser
        .clipboard_action(&tab_id, "local-desktop", &op, text.as_deref())
        .await
        .map_err(error)
}

#[tauri::command]
async fn browser_devtools_subscribe(
    state: State<'_, AppState>,
    tab_id: String,
    on_event: Channel<serde_json::Value>,
) -> CommandResult<browser::BrowserDevtoolsSubscribeResult> {
    for ev in state.browser.build_devtools_backlog(&tab_id) {
        if on_event.send(ev).is_err() {
            return Ok(browser::BrowserDevtoolsSubscribeResult { subscription_id: 0 });
        }
    }
    let subscription_id = state.browser.allocate_devtools_subscription_id();
    let mut devtools_rx = state.browser.process_manager().subscribe_devtools();
    let mut native_devtools_rx = state.browser.native_manager().subscribe_devtools();
    let mut control_rx = state.browser.control_lock().subscribe_events();
    let browser_mgr = Arc::clone(&state.browser);
    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                res = devtools_rx.recv() => {
                    match res {
                        Ok(ev) => {
                            for mapped in browser_mgr.map_devtools_event(&tab_id, ev) {
                                if on_event.send(mapped).is_err() {
                                    browser_mgr.remove_devtools_subscription_entry(subscription_id).await;
                                    return;
                                }
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                res = native_devtools_rx.recv() => {
                    match res {
                        Ok(ev) => {
                            for mapped in browser_mgr.map_devtools_event(&tab_id, ev) {
                                if on_event.send(mapped).is_err() {
                                    browser_mgr.remove_devtools_subscription_entry(subscription_id).await;
                                    return;
                                }
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
                res = control_rx.recv() => {
                    match res {
                        Ok(view) => {
                            if view.tab_id == tab_id {
                                let mapped = browser::BrowserControlStateView::from_status_view(&view);
                                if on_event.send(json!({
                                    "type": "controlState",
                                    "tabId": tab_id,
                                    "state": mapped,
                                })).is_err() {
                                    browser_mgr.remove_devtools_subscription_entry(subscription_id).await;
                                    return;
                                }
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
        browser_mgr
            .remove_devtools_subscription_entry(subscription_id)
            .await;
    });
    state
        .browser
        .register_devtools_subscription(subscription_id, handle.abort_handle())
        .await;
    Ok(browser::BrowserDevtoolsSubscribeResult { subscription_id })
}

#[tauri::command]
async fn browser_devtools_unsubscribe(
    state: State<'_, AppState>,
    subscription_id: u32,
) -> CommandResult<bool> {
    Ok(state.browser.unsubscribe_devtools(subscription_id).await)
}

#[tauri::command]
async fn browser_network_body(
    state: State<'_, AppState>,
    tab_id: String,
    request_id: String,
) -> CommandResult<browser::BrowserNetworkBodyView> {
    state
        .browser
        .get_network_body(&tab_id, &request_id)
        .await
        .map_err(error)
}

#[tauri::command]
async fn browser_control_takeover(
    state: State<'_, AppState>,
    tab_id: String,
    reason: Option<String>,
) -> CommandResult<browser::BrowserControlStateView> {
    Ok(state
        .browser
        .control_takeover(&tab_id, "local-desktop", reason))
}

#[tauri::command]
async fn browser_control_release(
    state: State<'_, AppState>,
    tab_id: String,
) -> CommandResult<browser::BrowserControlStateView> {
    Ok(state.browser.control_release(&tab_id))
}

#[tauri::command]
async fn browser_control_status(
    state: State<'_, AppState>,
    tab_id: String,
) -> CommandResult<browser::BrowserControlStateView> {
    Ok(state.browser.control_status(&tab_id))
}

#[tauri::command]
async fn browser_control_release_session(
    state: State<'_, AppState>,
    session_key: String,
) -> CommandResult<usize> {
    Ok(state.browser.control_release_session(&session_key))
}

#[tauri::command]
async fn browser_control_end_ai_lease(
    state: State<'_, AppState>,
    session_key: String,
) -> CommandResult<usize> {
    Ok(state.browser.control_end_ai_lease_session(&session_key))
}

#[tauri::command]
async fn browser_element_picker_set(
    state: State<'_, AppState>,
    tab_id: String,
    enabled: bool,
) -> CommandResult<bool> {
    state
        .browser
        .set_element_picker(&tab_id, enabled)
        .await
        .map_err(error)
}

#[tauri::command]
async fn browser_ssh_forward_open(
    state: State<'_, AppState>,
    host: String,
    remote_port: u16,
) -> CommandResult<browser::BrowserPortForwardResult> {
    Box::pin(async {
        let sess = {
            let hosts = state.hosts.lock().await;
            match hosts.get(&host).map(|c| &c.phase) {
                Some(ConnectionPhase::Open(s)) if !s.remote.closed() => Arc::clone(s),
                _ => bail!("主机 '{host}' 当前未连接，无法建立 SSH 端口转发。"),
            }
        };
        state
            .browser
            .open_ssh_forward(&host, &sess.remote, remote_port)
            .await
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn browser_ssh_forward_stop(
    state: State<'_, AppState>,
    host: String,
    remote_port: u16,
) -> CommandResult<bool> {
    Ok(state.browser.stop_ssh_forward(&host, remote_port).await)
}

fn main() {
    logging::init();
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // Disable opener's global JS click interceptor so embedded native browser child WebViews
        // handle `<a target="_blank">` clicks natively via `on_new_window` instead of failing ACL.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let config_migration = ssh::SshStore::migrate_legacy_config_dir(&config_dir);
            log_legacy_migration("config", &config_migration);
            if let Ok(data_dir) = app.path().app_data_dir() {
                let same_dir = data_dir == config_dir
                    || matches!(
                        (
                            std::fs::canonicalize(&data_dir),
                            std::fs::canonicalize(&config_dir),
                        ),
                        (Ok(a), Ok(b)) if a == b
                    );
                if !same_dir {
                    let data_migration = ssh::SshStore::migrate_legacy_sibling_dir(&data_dir);
                    log_legacy_migration("data", &data_migration);
                }
            }
            logging::info(&format!("setup config_dir={}", config_dir.display()));
            let (workspaces_store, conversations) = tauri::async_runtime::block_on(async {
                fs::create_dir_all(&config_dir).await?;
                let path = config_dir.join("projects.json");
                let workspaces_store = match fs::read(path).await {
                    Ok(json) => workspaces::WorkspaceStore::from_json_bytes(&json)
                        .context("Invalid projects.json")?,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        workspaces::WorkspaceStore::default()
                    }
                    Err(err) => return Err(anyhow::Error::from(err)),
                };
                let conv_path = config_dir.join("conversations.json");
                let conversations = match fs::read(conv_path).await {
                    Ok(json) => {
                        serde_json::from_slice::<ConversationCache>(&json).unwrap_or_default()
                    }
                    Err(_) => ConversationCache::default(),
                };
                Ok((workspaces_store, conversations))
            })
            .inspect_err(|err| logging::error(&format!("setup failed: {err:#}")))?;
            let ssh_store = ssh::SshStore::new(config_dir.clone());
            let initial_settings = tauri::async_runtime::block_on(ssh_store.get_settings())
                .unwrap_or_default();
            let initial_minimize_to_tray = initial_settings.minimize_to_tray;
            let initial_notifications_enabled = initial_settings.notifications_enabled;
            let tray_ready = match setup_system_tray(app) {
                Ok(ready) => ready,
                Err(err) => {
                    logging::info(&format!(
                        "system tray unavailable (falling back cleanly): {err:#}"
                    ));
                    false
                }
            };
            #[cfg(target_os = "macos")]
            if let Err(err) = setup_macos_app_menu(app) {
                logging::error(&format!("failed to initialize macOS app menu: {err:#}"));
            }
            let plugins_dir = config_dir.join("plugins");
            let mobile_link_mgr = mobile_link::MobileLinkManager::new(config_dir.clone());
            let remote_ws_mgr = remote_workspace::RemoteWorkspaceManager::new(config_dir.clone());
            let browser_mgr = browser::BrowserManager::new(config_dir.clone(), ssh_store.clone());
            browser_mgr.attach_app_handle(app.handle().clone());
            {
                let rw_for_browser_events = Arc::clone(&remote_ws_mgr);
                browser_mgr.attach_remote_workspace_hooks(
                    remote_ws_mgr.connected_client_count_handle(),
                    Arc::new(move |ev, payload| {
                        let rw = Arc::clone(&rw_for_browser_events);
                        tauri::async_runtime::spawn(async move {
                            rw.broadcast_host_event(&ev, payload).await;
                        });
                    }),
                );
            }
            browser_mgr.set_engine_mode(browser::BrowserEngineMode::from_str_lossy(
                &initial_settings.browser_engine_mode,
            ));
            let window_state_mgr = Arc::new(window_state::WindowStateManager::load(
                config_dir.clone(),
            ));
            if let Some(main_win) = app.get_webview_window("main") {
                let monitors: Vec<window_state::MonitorRect> = main_win
                    .available_monitors()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|m| {
                        let pos = m.position();
                        let size = m.size();
                        window_state::MonitorRect {
                            x: pos.x,
                            y: pos.y,
                            width: size.width,
                            height: size.height,
                        }
                    })
                    .collect();
                let restored = window_state_mgr.snapshot().sanitized(&monitors);
                window_state_mgr.set_restoring(true);
                let _ = main_win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
                    restored.width,
                    restored.height,
                )));
                if let (Some(x), Some(y)) = (restored.x, restored.y) {
                    let _ = main_win.set_position(tauri::Position::Physical(
                        tauri::PhysicalPosition::new(x, y),
                    ));
                }
                if restored.maximized {
                    let _ = main_win.maximize();
                }
                let restore_guard = Arc::clone(&window_state_mgr);
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    restore_guard.set_restoring(false);
                });
            }
            app.manage(AppState {
                ssh: ssh_store,
                ls: ls::LsManager::new(config_dir.clone()),
                plugins: plugins::PluginHost::new(plugins_dir),
                pricing: pricing::PricingStore::new(config_dir),
                mobile_link: Arc::clone(&mobile_link_mgr),
                remote_workspace: Arc::clone(&remote_ws_mgr),
                browser: Arc::clone(&browser_mgr),
                hosts: Arc::new(Mutex::new(HashMap::new())),
                workspaces: Mutex::new(workspaces_store),
                file_candidates: file_candidates::FileCandidateCache::default(),
                conversations: Mutex::new(conversations),
                draft_storage: Mutex::new(()),
                terminals: terminal::TerminalManager::default(),
                active_streams: Arc::new(AtomicUsize::new(0)),
                active_subscription: Mutex::new(None),
                remote_subscriptions: Mutex::new(HashMap::new()),
                next_subscription_id: std::sync::atomic::AtomicU64::new(0),
                last_restart_ms: Mutex::new(HashMap::new()),
                html_previews: Mutex::new(std::collections::VecDeque::new()),
                account_logins: Mutex::new(HashMap::new()),
                dropped_paths: std::sync::Mutex::new(std::collections::VecDeque::new()),
                minimize_to_tray: AtomicBool::new(initial_minimize_to_tray),
                tray_ready: AtomicBool::new(tray_ready),
                close_request: CloseRequest::default(),
                pending_update: updater::PendingUpdateStore::default(),
                window_state: window_state_mgr,
            });
            let mobile_backend = Arc::new(TauriMobileBackend {
                app: app.handle().clone(),
                cascade_projects: Mutex::new(HashMap::new()),
            });
            let notify_app = app.handle().clone();
            let status_cb: mobile_link::StatusChangeCallback = Arc::new(move || {
                let _ = notify_app.emit("mobile-link-status-changed", json!({}));
            });
            tauri::async_runtime::spawn(async move {
                mobile_link_mgr
                    .attach_backend(mobile_backend, Some(status_cb))
                    .await;
            });
            let remote_dispatcher = Arc::new(remote_dispatch::TauriRemoteDispatcher {
                app: app.handle().clone(),
            });
            let rw_status_app = app.handle().clone();
            let rw_status_cb: remote_workspace::StatusCallback = Arc::new(move || {
                let _ = rw_status_app.emit("remote-workspace-status-changed", json!({}));
            });
            let rw_event_app = app.handle().clone();
            let rw_event_cb = Arc::new(move |ev: String, payload: serde_json::Value| {
                let _ = rw_event_app.emit(&ev, payload);
            });
            let ssh_auth_app = app.handle().clone();
            let ssh_auth_rw = Arc::clone(&remote_ws_mgr);
            ssh::global_auth_broker().set_emitter(Arc::new(move |ev, payload| {
                let _ = ssh_auth_app.emit(ev, payload.clone());
                let rw = Arc::clone(&ssh_auth_rw);
                let ev_owned = ev.to_owned();
                tauri::async_runtime::spawn(async move {
                    rw.broadcast_host_event(&ev_owned, payload).await;
                });
            }));
            let browser_for_rw = Arc::clone(&browser_mgr);
            tauri::async_runtime::spawn(async move {
                remote_ws_mgr
                    .set_binary_handler(Some(
                        Arc::clone(&browser_for_rw)
                            as Arc<dyn remote_workspace::RemoteBinaryHandler>,
                    ))
                    .await;
                remote_ws_mgr
                    .set_blocked_port_checker(Some(browser_for_rw.blocked_port_checker()))
                    .await;
                remote_ws_mgr
                    .attach(remote_dispatcher, Some(rw_status_cb), Some(rw_event_cb))
                    .await;
                if let Ok(st) = remote_ws_mgr.status().await
                    && st.listen_port > 0
                {
                    browser_for_rw.block_local_port(st.listen_port);
                }
            });
            let browser_for_reap = Arc::clone(&browser_mgr);
            let app_for_reap = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                browser_for_reap.reap_stale_local_leases().await;
                if let Some(state) = app_for_reap.try_state::<AppState>()
                    && let Ok(settings) = state.ssh.get_settings().await
                {
                    sync_reply_suggestions_for_connected_hosts(&state, &settings).await;
                }
            });
            notifications::init_native_notifications(
                app.handle(),
                initial_notifications_enabled,
            );
            logging::info("setup completed");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event
                && let Some(state) = window.try_state::<AppState>()
                && let Ok(mut guard) = state.dropped_paths.lock()
            {
                for p in paths {
                    guard.push_back(p.clone());
                    while guard.len() > 64 {
                        guard.pop_front();
                    }
                }
            }
            if matches!(event, WindowEvent::Resized(_) | WindowEvent::Moved(_))
                && window.label() == "main"
                && let Some(state) = window.try_state::<AppState>()
            {
                let maximized = window.is_maximized().unwrap_or(false);
                let minimized = window.is_minimized().unwrap_or(false);
                let size = window.inner_size().ok().map(|s| (s.width, s.height));
                let pos = window.outer_position().ok().map(|p| (p.x, p.y));
                if let Some(generation) =
                    state.window_state.observe(maximized, minimized, size, pos)
                {
                    let mgr = Arc::clone(&state.window_state);
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(400)).await;
                        if let Err(err) = mgr.flush_if_generation(generation) {
                            logging::error(&format!("failed to persist window state: {err:#}"));
                        }
                    });
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event
                && window.label() == "main"
                && let Some(state) = window.try_state::<AppState>()
            {
                let maximized = window.is_maximized().unwrap_or(false);
                let minimized = window.is_minimized().unwrap_or(false);
                let size = window.inner_size().ok().map(|s| (s.width, s.height));
                let pos = window.outer_position().ok().map(|p| (p.x, p.y));
                let _ = state.window_state.observe(maximized, minimized, size, pos);
                if let Err(err) = state.window_state.flush_now() {
                    logging::error(&format!("failed to flush window state on close: {err:#}"));
                }
                let minimize_to_tray = state.minimize_to_tray.load(Ordering::SeqCst)
                    && state.tray_ready.load(Ordering::SeqCst);
                match state.close_request.request(minimize_to_tray) {
                    CloseRequestAction::AlreadyClosing => {}
                    CloseRequestAction::Hide => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    CloseRequestAction::Notify => {
                        api.prevent_close();
                        notify_close_request(window.app_handle());
                    }
                }
            }
        })
        .register_asynchronous_uri_scheme_protocol("agpreview", |ctx, request, responder| {
            let app_handle = ctx.app_handle().clone();
            let req_path = request.uri().path().to_owned();
            tauri::async_runtime::spawn(async move {
                let response = serve_agpreview_request(&app_handle, &req_path).await;
                responder.respond(response);
            });
        })
        .register_asynchronous_uri_scheme_protocol("agplugin", |ctx, request, responder| {
            let app_handle = ctx.app_handle().clone();
            let uri_host = request.uri().host().map(str::to_owned);
            let uri_path = request.uri().path().to_owned();
            tauri::async_runtime::spawn(async move {
                let response =
                    serve_agplugin_request(&app_handle, uri_host.as_deref(), &uri_path).await;
                responder.respond(response);
            });
        })
        .invoke_handler(tauri::generate_handler![
            get_app_log_path,
            log_frontend_error,
            get_local_update_channel,
            set_local_update_channel,
            get_local_minimize_to_tray,
            set_local_minimize_to_tray,
            check_app_update,
            install_app_update,
            check_github_release_fallback,
            open_release_url,
            sidebar,
            get_app_settings,
            save_app_settings,
            scan_local_targets,
            save_ssh_host,
            delete_ssh_host,
            test_ssh_host,
            respond_ssh_auth_prompt,
            app_ssh_public_key,
            regenerate_app_ssh_key,
            list_known_hosts,
            trust_ssh_host_key,
            remove_known_host,
            ls_status,
            ls_fetch_official_releases,
            ls_install,
            ls_import_official,
            ls_activate,
            ls_uninstall,
            ls_set_custom_path,
            add_project,
            hide_project,
            unhide_project,
            list_host_projects,
            list_host_workspaces,
            list_host_directories,
            create_workspace,
            rename_workspace,
            add_workspace_dir,
            remove_workspace_dir,
            set_workspace_primary_dir,
            delete_workspace,
            connect,
            get_ls_memory_usage,
            restart_ls_smoothly,
            check_official_conflict,
            stop_official_conflict,
            disconnect,
            host_status,
            upgrade_language_server,
            open_login,
            submit_login,
            account_auth_status,
            start_account_login,
            switch_account_login_to_code,
            submit_account_login_code,
            cancel_account_login,
            logout_account,
            open_account_login_browser,
            model_catalog,
            get_user_quota,
            get_usage_dashboard,
            get_pricing_catalog,
            get_custom_pricing,
            save_custom_pricing_rate,
            delete_custom_pricing_rate,
            list_conversations,
            load_conversation,
            update_conversation,
            set_conversation_approval_policy,
            search_conversations,
            search_conversation_bodies,
            delete_conversation,
            send_message,
            dispatch_message,
            subscribe_conversation,
            unsubscribe_conversation,
            fork_conversation,
            get_suggested_user_input,
            move_conversation_project,
            edit_and_resend,
            export_conversation_markdown,
            get_slash_commands,
            diagnose_error_zh,
            load_btw_threads,
            save_btw_threads,
            swarm_snapshot,
            swarm_transcript,
            swarm_stop,
            list_project_dir,
            read_project_file,
            read_project_file_binary,
            save_project_file,
            create_project_entry,
            rename_project_entry,
            delete_project_entry,
            search_file_candidates,
            search_workspace,
            replace_in_workspace,
            reveal_in_explorer,
            open_in_external_editor,
            git_status,
            git_file_diff,
            git_stage,
            git_unstage,
            git_discard_file,
            git_commit,
            git_branches,
            git_checkout,
            git_push,
            git_pull,
            git_log,
            git_commit_files,
            git_commit_file_diff,
            git_stash_list,
            git_stash_apply,
            git_stash_drop,
            list_customizations,
            toggle_mcp_server,
            toggle_ls_plugin,
            uninstall_ls_plugin,
            get_marketplace_customization,
            install_marketplace_customization,
            list_plugin_auth_providers,
            start_plugin_auth_sign_in,
            submit_plugin_auth_secret,
            sign_out_plugin_auth_provider,
            set_default_plugin_auth_account,
            read_customization_file,
            write_customization_file,
            create_customization_item,
            probe_mcp_server,
            get_storage_stats,
            load_composer_drafts,
            save_composer_drafts,
            composer_draft_revision,
            clear_composer_drafts,
            clear_app_caches,
            scan_orphan_conversations,
            snapshot_conversation_index,
            read_app_log_tail,
            read_task_log_tail,
            read_inline_image,
            read_artifact_file,
            read_html_preview,
            read_local_dropped_file,
            get_active_stream_count,
            claim_close_request,
            finish_close_request,
            confirm_force_close,
            cancel_chat,
            respond_approval,
            get_diffs,
            discard_diff,
            terminal_open,
            terminal_write,
            terminal_resize,
            terminal_close,
            plugin_list,
            plugin_inspect_package,
            plugin_install_package,
            plugin_set_granted_permissions,
            plugin_get_registry_url,
            plugin_set_registry_url,
            plugin_fetch_registry,
            plugin_install_remote,
            plugin_dev_mount,
            plugin_dev_unmount,
            plugin_enable,
            plugin_disable,
            plugin_uninstall,
            plugin_purge,
            plugin_get_settings,
            plugin_set_settings,
            plugin_invoke_capability,
            mobile_link_status,
            mobile_link_update_config,
            mobile_link_start_pairing,
            mobile_link_cancel_pairing,
            mobile_link_resolve_pairing,
            mobile_link_unpair,
            open_baocode_url,
            remote_workspace_status,
            remote_workspace_update_host_config,
            remote_workspace_create_invite,
            remote_workspace_cancel_invite,
            remote_workspace_revoke_client,
            remote_workspace_disconnect_client,
            remote_workspace_connect,
            remote_workspace_disconnect,
            remote_workspace_remove_profile,
            remote_workspace_update_startup_prefs,
            remote_workspace_proxy_invoke,
            remote_workspace_proxy_stream,
            remote_workspace_proxy_binary_stream,
            remote_workspace_send_binary,
            remote_workspace_tcp_forward_open,
            remote_workspace_tcp_forward_stop,
            remote_workspace_get_handoff_snapshot,
            remote_workspace_save_handoff_snapshot,
            open_external_url,
            browser_engine_status,
            browser_engine_set,
            browser_native_sync_bounds,
            browser_native_open_devtools,
            browser_runtime_status,
            browser_runtime_install,
            browser_runtime_cancel_install,
            browser_runtime_set_custom_path,
            browser_profile_clear,
            browser_session_set,
            browser_session_migrate,
            browser_tab_list,
            browser_tab_create,
            browser_tab_close,
            browser_tab_activate,
            browser_tab_navigate,
            browser_tab_resize,
            browser_stream_subscribe,
            browser_stream_unsubscribe,
            browser_binary_input,
            browser_input_mouse,
            browser_input_key,
            browser_input_ime_insert,
            browser_input_clipboard,
            browser_devtools_subscribe,
            browser_devtools_unsubscribe,
            browser_network_body,
            browser_control_takeover,
            browser_control_release,
            browser_control_status,
            browser_control_release_session,
            browser_control_end_ai_lease,
            browser_element_picker_set,
            browser_ssh_forward_open,
            browser_ssh_forward_stop,
            notifications::send_desktop_notification,
            notifications::list_system_notification_sounds,
            notifications::play_notification_sound,
            notifications::set_app_badge_count,
            notifications::request_window_attention,
            notifications::is_main_window_focused,
            notifications::update_tray_attention,
        ])
        .build(tauri::generate_context!());
    let app = match result {
        Ok(app) => app,
        Err(err) => {
            logging::error(&format!("fatal tauri build error: {err:#}"));
            panic!("Could not build AntiCode: {err}");
        }
    };
    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::ExitRequested { code: None, api, .. } = &event
            && app_handle.get_webview_window("main").is_some()
            && let Some(state) = app_handle.try_state::<AppState>()
            && !state.close_request.is_closing()
        {
            api.prevent_exit();
            request_app_quit(app_handle);
            return;
        }

        if let tauri::RunEvent::Exit = event {
            logging::info("app exiting: gracefully closing browser subsystem and language servers");
            if let Some(state) = app_handle.try_state::<AppState>() {
                let _ = state.window_state.flush_now();
                tauri::async_runtime::block_on(async {
                    state.browser.shutdown_all(Duration::from_millis(1200)).await;
                    let sessions: Vec<Arc<HostSession>> = {
                        let mut hosts = state.hosts.lock().await;
                        hosts
                            .drain()
                            .filter_map(|(_, conn)| match conn.phase {
                                ConnectionPhase::Open(sess) => Some(sess),
                                ConnectionPhase::Connecting => None,
                            })
                            .collect()
                    };
                    for sess in sessions {
                        let _ =
                            tokio::time::timeout(Duration::from_millis(1200), sess.remote.close())
                                .await;
                    }
                });
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_distinguishes_login_from_an_unavailable_model_catalog() {
        let status = |config| json!({"userStatus": {"cascadeModelConfigData": config}});
        assert!(matches!(
            readiness_catalog_error(&status(json!({
                "errorMessage": "You are not logged into Antigravity."
            }))),
            Some((HostReadinessIssue::NotSignedIn, _))
        ));
        assert!(matches!(
            readiness_catalog_error(&status(json!({"clientModelConfigs": []}))),
            Some((
                HostReadinessIssue::ModelCatalog,
                "GetUserStatus: no available chat models"
            ))
        ));
        assert!(
            readiness_catalog_error(&status(json!({"clientModelConfigs": [
                {"label": "Available", "modelOrAlias": {"model": "MODEL_TEST"}}
            ]})))
            .is_none()
        );
    }

    #[test]
    fn refresh_invalidates_only_changed_or_removed_endpoints() {
        let host = ssh::Host {
            alias: "dev".into(),
            label: "dev".into(),
            kind: ssh::TargetKind::Ssh,
            hostname: "example".into(),
            user: "me".into(),
            port: 22,
            wsl_distro: None,
            auth_method: Some(ssh::AuthMethod::AppKey),
            private_key_path: None,
            has_password: false,
            has_passphrase: false,
        };
        let connections = HashMap::from([(
            host.alias.clone(),
            Connection {
                endpoint: Arc::new(host.clone()),
                phase: ConnectionPhase::Connecting,
            },
        )]);
        assert!(stale_hosts(&connections, std::slice::from_ref(&host)).is_empty());
        for changed in [
            ssh::Host {
                hostname: "new".into(),
                ..host.clone()
            },
            ssh::Host {
                user: "new".into(),
                ..host.clone()
            },
            ssh::Host {
                port: 2222,
                ..host.clone()
            },
            ssh::Host {
                auth_method: Some(ssh::AuthMethod::Password),
                has_password: true,
                ..host
            },
        ] {
            assert_eq!(stale_hosts(&connections, &[changed]), ["dev"]);
        }
        assert_eq!(stale_hosts(&connections, &[]), ["dev"]);
    }

    #[test]
    fn active_stream_guard_decrements_on_drop_and_early_error() {
        let counter = Arc::new(AtomicUsize::new(0));
        {
            let _g1 = ActiveStreamGuard::acquire(&counter);
            assert_eq!(counter.load(Ordering::SeqCst), 1);
            let res: Result<()> = (|| {
                let _g2 = ActiveStreamGuard::acquire(&counter);
                assert_eq!(counter.load(Ordering::SeqCst), 2);
                bail!("boom")
            })();
            assert!(res.is_err());
            assert_eq!(counter.load(Ordering::SeqCst), 1);
        }
        assert_eq!(counter.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn close_request_repeats_wake_up_without_revoking_the_claim() {
        let close = CloseRequest::default();
        assert!(close.claim(0).is_none());
        assert_eq!(close.request(true), CloseRequestAction::Hide);
        assert!(close.claim(0).is_none());

        // A tray quit (or a window close without tray support) persists even if no UI is listening.
        assert_eq!(close.request(false), CloseRequestAction::Notify);
        assert_eq!(close.request(true), CloseRequestAction::Notify);
        let claim = close.claim(3).unwrap();
        assert_eq!(
            serde_json::to_value(&claim).unwrap(),
            json!({
                "requestToken": claim.request_token,
                "claimToken": claim.claim_token,
                "activeStreamCount": 3,
            })
        );
        assert_eq!(close.request(false), CloseRequestAction::Notify);
        assert_eq!(close.request(true), CloseRequestAction::Notify);
        assert!(close.resolve(&claim.request_token, &claim.claim_token, CloseRequestState::Closing));
        assert_eq!(close.request(true), CloseRequestAction::AlreadyClosing);
        assert!(close.claim(0).is_none());
        assert!(!close.resolve(&claim.request_token, &claim.claim_token, CloseRequestState::Idle));
    }

    #[test]
    fn close_request_can_be_reclaimed_but_stale_or_mismatched_tokens_cannot_resolve_it() {
        let close = CloseRequest::default();
        close.request(false);
        let old = close.claim(4).unwrap();
        let current = close.claim(2).unwrap();
        assert_eq!(current.request_token, old.request_token);
        assert_ne!(current.claim_token, old.claim_token);
        assert_eq!(current.active_stream_count, 2);
        for next in [CloseRequestState::Idle, CloseRequestState::Closing] {
            assert!(!close.resolve(&old.request_token, &old.claim_token, next));
        }
        assert!(!close.resolve("wrong request", &current.claim_token, CloseRequestState::Closing));
        assert!(close.resolve(&current.request_token, &current.claim_token, CloseRequestState::Idle));
        assert!(close.claim(0).is_none());

        close.request(false);
        let next = close.claim(0).unwrap();
        assert_ne!(next.request_token, current.request_token);
        assert!(!close.resolve(&current.request_token, &current.claim_token, CloseRequestState::Idle));
        assert!(close.resolve(&next.request_token, &next.claim_token, CloseRequestState::Closing));
    }

    #[test]
    fn close_request_does_not_wait_for_a_claim_without_the_main_window() {
        let close = CloseRequest::default();
        close.request(false);
        let claim = close.claim(0).unwrap();
        assert!(close.exit_without_main_window());
        assert!(!close.exit_without_main_window());
        assert!(!close.resolve(&claim.request_token, &claim.claim_token, CloseRequestState::Closing));
        assert_eq!(close.request(false), CloseRequestAction::AlreadyClosing);
    }

    #[test]
    fn sanitize_btw_cascade_id_rejects_traversal_and_accepts_safe_ids() {
        assert_eq!(
            sanitize_btw_cascade_id("abc-123_XYZ").unwrap(),
            "abc-123_XYZ"
        );
        for bad in [
            "",
            "   ",
            "../secret",
            "a/b",
            r"a\b",
            "..",
            "id\nwith\nnewline",
        ] {
            assert!(sanitize_btw_cascade_id(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn filter_visible_projects_excludes_hidden_entries() {
        let mut settings = ssh::AppSettings::default();
        settings.hide_project("local", "/home/me/hidden/");
        settings.hide_project("win", r"D:\Code\Hidden\");

        let projects = Projects::from([
            (
                "local".to_owned(),
                vec!["/home/me/hidden".to_owned(), "/home/me/visible".to_owned()],
            ),
            ("win".to_owned(), vec![r"d:\code\hidden".to_owned()]),
        ]);
        let visible = filter_visible_projects(&projects, &settings);
        assert_eq!(
            visible.get("local").cloned(),
            Some(vec!["/home/me/visible".to_owned()])
        );
        assert!(!visible.contains_key("win"));
    }

    #[test]
    fn extracts_oauth_auth_code_from_raw_or_callback_url() {
        assert_eq!(
            extract_oauth_auth_code("4/0Ab-example_code").unwrap(),
            "4/0Ab-example_code"
        );
        assert_eq!(
            extract_oauth_auth_code(
                "https://antigravity.google/oauth-callback?state=xyz&code=4%2F0Ab_test&scope=email"
            )
            .unwrap(),
            "4/0Ab_test"
        );
        assert!(extract_oauth_auth_code("").is_err());
        assert!(
            extract_oauth_auth_code("https://antigravity.google/oauth-callback?state=xyz").is_err()
        );
        assert!(extract_oauth_auth_code("4/0Ab extra").is_err());
    }

    #[test]
    fn ensure_project_still_rejects_empty_and_unregistered_paths() {
        let mut store = workspaces::WorkspaceStore::default();
        store
            .create_workspace(
                "local",
                vec!["/home/me/app".to_owned(), "/home/me/shared".to_owned()],
                Some("App".to_owned()),
                None,
            )
            .unwrap();
        assert!(store.contains_path("local", "/home/me/app"));
        assert!(store.contains_path("local", "/home/me/shared"));
        assert!(!store.contains_path("local", ""));
        assert!(!store.contains_path("local", "/home/me/other"));
        assert!(!store.contains_path("missing", ""));

        // Standalone project-less chat is allowed on dispatch while unconfigured non-empty paths are rejected
        assert_eq!(
            resolve_dispatch_workspace_paths(&store, "local", None, None, "", None).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            resolve_dispatch_workspace_paths(&store, "missing", None, None, "   ", None).unwrap(),
            Vec::<String>::new()
        );
        assert!(
            resolve_dispatch_workspace_paths(&store, "local", None, None, "/home/me/other", None)
                .is_err()
        );
        assert_eq!(
            resolve_dispatch_workspace_paths(&store, "local", None, None, "/home/me/app", None)
                .unwrap(),
            vec!["/home/me/app".to_owned(), "/home/me/shared".to_owned()]
        );
    }

    #[test]
    fn binary_preview_helpers_clamp_limit_and_detect_mime() {
        assert_eq!(clamp_binary_preview_max_bytes(None), MAX_BINARY_PREVIEW_BYTES);
        assert_eq!(clamp_binary_preview_max_bytes(Some(0)), MAX_BINARY_PREVIEW_BYTES);
        assert_eq!(clamp_binary_preview_max_bytes(Some(1024)), 1024);
        assert_eq!(
            clamp_binary_preview_max_bytes(Some(u64::MAX)),
            MAX_BINARY_PREVIEW_BYTES
        );

        assert_eq!(guess_binary_preview_mime("assets/logo.PNG"), "image/png");
        assert_eq!(guess_binary_preview_mime("docs/spec.pdf"), "application/pdf");
        assert_eq!(guess_binary_preview_mime("media/clip.mp4"), "video/mp4");
        assert_eq!(guess_binary_preview_mime("media/voice.m4a"), "audio/mp4");
        assert_eq!(
            guess_binary_preview_mime("bin/unknown.dat"),
            "application/octet-stream"
        );

        let payload = serde_json::to_value(ProjectBinaryFile {
            path: "img/demo.png".into(),
            base64: "AQID".into(),
            size_bytes: 3,
            too_large: false,
            mime_type: "image/png".into(),
        })
        .unwrap();
        assert_eq!(payload["path"], "img/demo.png");
        assert_eq!(payload["base64"], "AQID");
        assert_eq!(payload["sizeBytes"], 3);
        assert_eq!(payload["tooLarge"], false);
        assert_eq!(payload["mimeType"], "image/png");
    }

    #[test]
    fn hydrate_state_never_locks_when_unauthorized_or_failed_and_backs_off() {
        let mut st = HydrateState::default();
        let t0 = Instant::now();

        // Unauthorized session must never hydrate
        assert!(!st.should_attempt(false, false, t0));
        assert!(!st.should_attempt(false, true, t0));

        // Authorized session attempts first hydrate
        assert!(st.should_attempt(true, false, t0));

        // AllLoadsFailed does not lock hydrated=true; enforces 15s backoff & max 3 auto retries
        st.record_outcome(chat::HydrateOutcome::AllLoadsFailed, t0);
        assert!(!st.hydrated);
        assert_eq!(st.failed_attempts, 1);
        assert!(!st.should_attempt(true, false, t0 + Duration::from_secs(5)));
        assert!(st.should_attempt(true, true, t0 + Duration::from_secs(5)));
        assert!(st.should_attempt(true, false, t0 + HYDRATE_RETRY_BACKOFF));

        st.record_outcome(
            chat::HydrateOutcome::AllLoadsFailed,
            t0 + HYDRATE_RETRY_BACKOFF,
        );
        st.record_outcome(
            chat::HydrateOutcome::AllLoadsFailed,
            t0 + HYDRATE_RETRY_BACKOFF * 2,
        );
        assert_eq!(st.failed_attempts, HYDRATE_MAX_AUTO_RETRIES);
        // Auto retries stop after cap, while manual force_refresh still works
        assert!(!st.should_attempt(true, false, t0 + HYDRATE_RETRY_BACKOFF * 10));
        assert!(st.should_attempt(true, true, t0 + HYDRATE_RETRY_BACKOFF * 10));

        // Completed locks auto hydrate until reset, while force_refresh stays allowed
        st.record_outcome(
            chat::HydrateOutcome::Completed,
            t0 + HYDRATE_RETRY_BACKOFF * 10,
        );
        assert!(st.hydrated);
        assert_eq!(st.failed_attempts, 0);
        assert!(!st.should_attempt(true, false, t0 + HYDRATE_RETRY_BACKOFF * 11));
        assert!(st.should_attempt(true, true, t0 + HYDRATE_RETRY_BACKOFF * 11));

        // Reset restores initial state for fresh post-login hydrate
        st.reset();
        assert!(!st.hydrated);
        assert!(st.should_attempt(true, false, t0 + HYDRATE_RETRY_BACKOFF * 11));
    }

    #[test]
    fn discovered_projects_cache_ttl_error_backoff_and_smart_miss_debounce() {
        let mut cache = DiscoveredProjectsCache::default();
        let t0 = Instant::now();
        let sample = chat::DiscoveredProject {
            id: "proj-1".into(),
            name: "one-host-pilot".into(),
            path: "/programs/one-host-pilot".into(),
            uri: "file:///programs/one-host-pilot".into(),
            paths: vec!["/programs/one-host-pilot".into()],
            uris: vec!["file:///programs/one-host-pilot".into()],
        };

        assert!(!cache.is_fresh(false, t0));
        assert!(cache.can_smart_miss_refresh(true, t0));

        // Successful fetch stays fresh for 60s
        cache.update(
            chat::DiscoveredProjectsFetch {
                projects: vec![sample.clone()],
                succeeded: true,
            },
            t0,
        );
        assert!(cache.is_fresh(false, t0 + Duration::from_secs(30)));
        assert!(!cache.is_fresh(true, t0 + Duration::from_secs(30)));
        assert!(!cache.is_fresh(false, t0 + PROJECT_CACHE_TTL));

        // Smart miss is debounced for 5s then allows immediate refresh
        assert!(!cache.can_smart_miss_refresh(false, t0 + Duration::from_secs(10)));
        assert!(!cache.can_smart_miss_refresh(true, t0 + Duration::from_secs(2)));
        assert!(cache.can_smart_miss_refresh(true, t0 + PROJECT_CACHE_SMART_MISS_DEBOUNCE));

        // Transient failure keeps previous known projects and backs off 10s
        let t1 = t0 + PROJECT_CACHE_TTL;
        cache.update(
            chat::DiscoveredProjectsFetch {
                projects: vec![],
                succeeded: false,
            },
            t1,
        );
        assert_eq!(cache.projects, vec![sample]);
        assert!(cache.is_fresh(false, t1 + Duration::from_secs(5)));
        assert!(!cache.is_fresh(false, t1 + PROJECT_CACHE_ERROR_TTL));

        cache.reset();
        assert!(cache.projects.is_empty());
        assert!(!cache.is_fresh(false, t1 + Duration::from_secs(1)));
    }

    #[test]
    fn auth_login_state_deduplicates_completion_and_supports_account_switch() {
        let auth = AuthLoginState::new(false);
        assert!(!auth.is_authorized());

        // First login: submit_account_login_code completes first, then background Login finishes
        let nonce1 = auth.begin_login_attempt();
        assert!(auth.complete_current_login());
        assert!(auth.is_authorized());
        assert!(!auth.complete_login_attempt(nonce1));
        assert!(!auth.mark_authorized());

        // Switching accounts while already authorized triggers exactly once
        let nonce2 = auth.begin_login_attempt();
        assert!(auth.complete_login_attempt(nonce2));
        assert!(!auth.complete_current_login());
        assert!(!auth.complete_login_attempt(nonce2));

        // Logout flips authorized back to false; next host_status / account_auth_status transition fires once
        auth.mark_logged_out();
        assert!(!auth.is_authorized());
        let nonce3 = auth.begin_login_attempt();
        assert!(auth.mark_authorized());
        assert!(auth.is_authorized());
        assert!(!auth.complete_login_attempt(nonce3));
    }
}
