#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use antigravity_desktop::{
    chat, files, logging, ls,
    remote::{self, Remote, latest_version},
    ssh, swarm, terminal,
};
use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tauri::{AppHandle, Manager, State, ipc::Channel};
use tauri_plugin_opener::OpenerExt;
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

type Projects = BTreeMap<String, Vec<String>>;
type ConversationCache = BTreeMap<String, Vec<chat::ConversationSummary>>;
type CommandResult<T> = std::result::Result<T, String>;

struct HostSession {
    remote: Remote,
    authorized: Mutex<bool>,
    hydrated: Mutex<bool>,
    project_cascades: Mutex<HashMap<String, String>>,
    active_cascades: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    file_mutations: Mutex<()>,
}

impl HostSession {
    fn new(remote: Remote, authorized: bool) -> Self {
        Self {
            remote,
            authorized: Mutex::new(authorized),
            hydrated: Mutex::new(false),
            project_cascades: Mutex::new(HashMap::new()),
            active_cascades: Mutex::new(HashMap::new()),
            file_mutations: Mutex::new(()),
        }
    }
}

struct Connection {
    endpoint: Arc<ssh::Host>,
    phase: ConnectionPhase,
}

enum ConnectionPhase {
    Connecting,
    Open(Arc<HostSession>),
}

struct AppState {
    ssh: ssh::SshStore,
    ls: ls::LsManager,
    hosts: Mutex<HashMap<String, Connection>>,
    projects: Mutex<Projects>,
    conversations: Mutex<ConversationCache>,
    terminals: terminal::TerminalManager,
}

#[derive(Serialize)]
struct Sidebar {
    hosts: Vec<ssh::Host>,
    projects: Projects,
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostReadiness {
    phase: HostStatus,
    files_ready: bool,
    language_server_version: String,
    language_server_update: Option<&'static str>,
    data_dir_mode: ssh::DataDirMode,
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
            phase,
            files_ready,
        }
    }
}

fn error(err: anyhow::Error) -> String {
    if let Some(raw) = ssh::extract_host_key_error(&err) {
        logging::info("command returned SSH host key verification prompt");
        return raw;
    }
    if let Some(raw) = remote::extract_official_conflict_error(&err) {
        logging::info("command returned official Antigravity conflict prompt");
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

async fn projects_file(app: &AppHandle) -> Result<PathBuf> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir).await?;
    Ok(dir.join("projects.json"))
}

async fn save_projects(path: &Path, projects: &Projects) -> Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    fs::write(&tmp, serde_json::to_vec_pretty(projects)?).await?;
    if let Err(err) = fs::rename(&tmp, path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err.into());
    }
    Ok(())
}

fn conversation_cache_key(host: &str, app_data_dir: &str) -> String {
    format!("{host}::{app_data_dir}")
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

fn fallback_title_from_input(text: &str) -> String {
    let clean = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut title: String = clean.chars().take(48).collect();
    if clean.chars().count() > 48 {
        title.push('…');
    }
    title
}

async fn disconnect_host_internal(state: &AppState, host: &str, close_terminals: bool) -> Result<()> {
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
        session.remote.close().await?;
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
                    tauri::async_runtime::spawn(async move {
                        let _ = session.remote.close().await;
                    });
                }
            }
            (hosts, invalidated)
        };
        for alias in &invalidated {
            state.terminals.close_host(alias).await;
        }
        let settings = state.ssh.get_settings().await.map_err(error)?;
        let conversations = {
            let guard = state.conversations.lock().await;
            let mut per_host = BTreeMap::new();
            for host in &hosts {
                let mode = settings.effective_data_dir_mode(&host.alias);
                let key = conversation_cache_key(&host.alias, mode.app_data_dir_name());
                if let Some(items) = guard.get(&key)
                    && !items.is_empty()
                {
                    per_host.insert(host.alias.clone(), items.clone());
                }
            }
            per_host
        };
        Ok(Sidebar {
            hosts,
            projects: state.projects.lock().await.clone(),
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
    state.ssh.save_settings(settings).await.map_err(error)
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
        let saved = state.ssh.save_ssh_host(input).await?;

        if let Some(prev) = previous_alias.as_deref()
            && prev != saved.alias
        {
            // Migrate projects.json key when SSH alias is renamed
            let mut projects = state.projects.lock().await;
            let mut next = projects.clone();
            if let Some(old_paths) = next.remove(prev) {
                let target_paths = next.entry(saved.alias.clone()).or_default();
                for path in old_paths {
                    if !target_paths.contains(&path) {
                        target_paths.push(path);
                    }
                }
                save_projects(&projects_file(&app).await?, &next).await?;
                *projects = next;
            }
            drop(projects);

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
        disconnect_host_internal(&state, &alias, true).await?;
        state.ssh.delete_ssh_host(&alias).await?;

        let mut projects = state.projects.lock().await;
        if projects.contains_key(&alias) {
            let mut next = projects.clone();
            next.remove(&alias);
            save_projects(&projects_file(&app).await?, &next).await?;
            *projects = next;
        }
        drop(projects);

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
async fn ls_fetch_official_releases() -> CommandResult<Vec<ls::LsReleaseItem>> {
    Box::pin(ls::fetch_official_releases())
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
        state
            .ls
            .install(&target, &version, execution_id.as_deref(), move |progress| {
                let _ = on_progress.send(progress);
            })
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
        let connection = hosts
            .get_mut(host)
            .context("Connect to the host first.")?;
        let ConnectionPhase::Open(previous) = &connection.phase else {
            bail!("Wait for host startup to finish.");
        };
        if target.host != *connection.endpoint || previous.remote.closed() {
            bail!("Reconnect to the host before switching the language server version.");
        }
        let authorized = *previous
            .authorized
            .try_lock()
            .context("Sign-in is still pending.")?;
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
        let previous = previous.clone();
        let endpoint = Arc::new(target.host.clone());
        connection.endpoint = endpoint.clone();
        connection.phase = ConnectionPhase::Connecting;
        (endpoint, previous, authorized)
    };

    let prev_version = previous.remote.version().to_owned();
    let prev_mode = previous.remote.data_dir_mode();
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
            let mut hosts = state.hosts.lock().await;
            let connection = hosts
                .get_mut(host)
                .filter(|connection| Arc::ptr_eq(&endpoint, &connection.endpoint))
                .context("Host settings changed during the language server switch.")?;
            connection.phase =
                ConnectionPhase::Open(Arc::new(HostSession::new(remote, was_authorized)));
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
                    connection.phase = ConnectionPhase::Open(Arc::new(HostSession::new(
                        restored,
                        was_authorized,
                    )));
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
            hosts.get(&host).and_then(|connection| match &connection.phase {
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

#[tauri::command]
async fn add_project(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    path: String,
) -> CommandResult<()> {
    Box::pin(async {
        let path = path.trim().to_owned();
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
        chat::workspace_uri(&path)?;
        let mut projects = state.projects.lock().await;
        let mut next = projects.clone();
        let paths = next.entry(host).or_default();
        if !paths.contains(&path) {
            paths.push(path);
            save_projects(&projects_file(&app).await?, &next).await?;
            *projects = next;
        }
        Ok(())
    })
    .await
    .map_err(error)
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
        logging::info(&format!("connect host={host} mode={mode:?}"));
        let (target, endpoint) = {
            let mut hosts = state.hosts.lock().await;
            match hosts.get(&host).map(|connection| &connection.phase) {
                Some(ConnectionPhase::Connecting) => bail!("This host is already connecting."),
                Some(ConnectionPhase::Open(session)) if !session.remote.closed() => return Ok(()),
                _ => {}
            }
            let target = state.ssh.resolve_target(&host).await?;
            let endpoint = Arc::new(target.host.clone());
            hosts.insert(
                host.clone(),
                Connection {
                    endpoint: endpoint.clone(),
                    phase: ConnectionPhase::Connecting,
                },
            );
            (target, endpoint)
        };
        let custom_path = state.ls.custom_path(&host).await.ok().flatten();
        let result = Remote::connect_target(target, &state.ls, custom_path.as_deref(), mode).await;
        let mut hosts = state.hosts.lock().await;
        if !hosts
            .get(&host)
            .is_some_and(|connection| Arc::ptr_eq(&connection.endpoint, &endpoint))
        {
            bail!("Host settings changed during connection. Reconnect to start a new session.");
        }
        match result {
            Ok(remote) => {
                logging::info(&format!(
                    "connect ok host={host} ls_version={} mode={:?}",
                    remote.version(),
                    remote.data_dir_mode()
                ));
                hosts.insert(
                    host,
                    Connection {
                        endpoint,
                        phase: ConnectionPhase::Open(Arc::new(HostSession::new(remote, false))),
                    },
                );
                Ok(())
            }
            Err(err) => {
                hosts.remove(&host);
                Err(err)
            }
        }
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
        remote::stop_official_conflict(&target, pid).await?;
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
    disconnect_host_internal(&state, &host, true)
        .await
        .map_err(error)
}

#[tauri::command]
async fn host_status(state: State<'_, AppState>, host: String) -> CommandResult<HostReadiness> {
    async {
        let session = session(&state, &host).await?;
        let mut authorized = session.authorized.lock().await;
        if *authorized {
            return Ok(HostReadiness::new(HostStatus::Online, true, &session.remote));
        }
        if session.remote.waiting_for_callback() {
            return Ok(HostReadiness::new(HostStatus::SignIn, false, &session.remote));
        }
        let files_ready = session.remote.unary("GetStatus", json!({})).await.is_ok();
        if files_ready
            && let Ok(status) = session.remote.unary("GetUserStatus", json!({})).await
            && chat::catalog_ready(&status)
        {
            *authorized = true;
            return Ok(HostReadiness::new(HostStatus::Online, true, &session.remote));
        }
        if session.remote.closed() {
            bail!("The language server stopped. Reconnect to start it again.");
        }
        let phase = if session.remote.waiting_for_callback() {
            HostStatus::SignIn
        } else if session.remote.callback_sent() {
            HostStatus::Authorizing
        } else {
            HostStatus::Starting
        };
        Ok(HostReadiness::new(phase, files_ready, &session.remote))
    }
    .await
    .map_err(error)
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
        let _ = state.ls.activate_marker_only(&target, latest_version()).await;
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
        let catalog = session.remote.unary("GetUserStatus", json!({})).await?;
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
async fn list_conversations(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    project: Option<String>,
    force_refresh: Option<bool>,
) -> CommandResult<Vec<chat::ConversationSummary>> {
    Box::pin(async {
        let session = session(&state, &host).await?;
        let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
        let cached = state
            .conversations
            .lock()
            .await
            .get(&cache_key)
            .cloned()
            .unwrap_or_default();
        let known_ids: Vec<String> = cached.iter().map(|c| c.cascade_id.clone()).collect();

        let should_hydrate = {
            let hydrated = session.hydrated.lock().await;
            !*hydrated || force_refresh.unwrap_or(false)
        };

        let live = chat::list_conversations_hydrated(
            &session.remote,
            project.as_deref(),
            &known_ids,
            should_hydrate,
        )
        .await?;

        if should_hydrate {
            *session.hydrated.lock().await = true;
        }

        if project.is_some() {
            return Ok(live);
        }

        // Only keep cached items that either appear in live LS or still have a .pb on disk (or if disk scan returned empty alongside empty live).
        let surviving_cached: Vec<chat::ConversationSummary> = if should_hydrate {
            let disk_ids: std::collections::HashSet<String> = session
                .remote
                .list_disk_conversation_ids(200)
                .await
                .into_iter()
                .collect();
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
        merged.truncate(80);
        logging::info(&format!(
            "list_conversations host={host} data_dir={} hydrated={should_hydrate} count={}",
            session.remote.app_data_dir(),
            merged.len()
        ));

        // Auto-sync official projects from LS and conversation workspace paths into the host's project list.
        let mut discovered_paths: Vec<String> = chat::list_discovered_projects(&session.remote)
            .await
            .into_iter()
            .map(|p| p.path)
            .collect();
        for item in &merged {
            for p in &item.workspace_paths {
                discovered_paths.push(p.clone());
            }
        }
        if !discovered_paths.is_empty() {
            let mut projects = state.projects.lock().await;
            let mut next = projects.clone();
            let entry = next.entry(host.clone()).or_default();
            let mut existing_keys: std::collections::HashSet<String> = entry
                .iter()
                .filter_map(|p| chat::workspace_uri(p).ok())
                .collect();
            let mut changed = false;
            for path in discovered_paths {
                let Ok(uri) = chat::workspace_uri(&path) else {
                    continue;
                };
                if existing_keys.insert(uri) {
                    entry.push(path);
                    changed = true;
                }
            }
            if changed
                && let Ok(file) = projects_file(&app).await
                && save_projects(&file, &next).await.is_ok()
            {
                *projects = next;
            }
        }

        {
            let mut guard = state.conversations.lock().await;
            guard.insert(cache_key, merged.clone());
            if let Ok(path) = conversations_file(&app).await {
                let _ = save_conversations(&path, &guard).await;
            }
        }

        Ok(merged)
    })
    .await
    .map_err(error)
}

#[tauri::command]
async fn list_host_projects(
    state: State<'_, AppState>,
    host: String,
) -> CommandResult<Vec<String>> {
    Ok(state
        .projects
        .lock()
        .await
        .get(&host)
        .cloned()
        .unwrap_or_default())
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
                .effective_data_dir_mode(&host)
                .app_data_dir_name(),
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
        session.active_cascades.lock().await.remove(&cascade_id);
        session
            .project_cascades
            .lock()
            .await
            .retain(|_, active| active != &cascade_id);
        let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
        {
            let mut guard = state.conversations.lock().await;
            if let Some(list) = guard.get_mut(&cache_key) {
                let before = list.len();
                list.retain(|item| item.cascade_id != cascade_id);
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

#[tauri::command]
async fn send_message(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    project: String,
    model: String,
    text: String,
    cascade_id: Option<String>,
    on_update: Channel<chat::ChatEvent>,
) -> CommandResult<String> {
    Box::pin(async {
        let existing_cascade = cascade_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let project_trimmed = project.trim().to_owned();
        if existing_cascade.is_none()
            && !state
                .projects
                .lock()
                .await
                .get(&host)
                .is_some_and(|paths| paths.contains(&project_trimmed))
        {
            bail!("This project is not configured for the selected host.");
        }
        let session = session(&state, &host).await?;
        if !project_trimmed.is_empty() && text.trim().starts_with("/swarm ") {
            session
                .remote
                .unary(
                    "AddTrackedWorkspace",
                    json!({"workspace": chat::workspace_uri(&project_trimmed)?}),
                )
                .await?;
        }
        let cascade_id = match existing_cascade {
            Some(existing) => chat::validate_cascade_id(existing)?.to_owned(),
            None => chat::start(&session.remote, &project_trimmed).await?,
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
        if !project_trimmed.is_empty() {
            session
                .project_cascades
                .lock()
                .await
                .insert(project_trimmed.clone(), cascade_id.clone());
        }
        let _ = on_update.send(chat::ChatEvent::Started {
            cascade_id: cascade_id.clone(),
        });

        let fallback_title = fallback_title_from_input(&text);
        let cache_key = conversation_cache_key(&host, session.remote.app_data_dir());
        let now = logging::now_utc_iso8601();
        {
            let uri_and_path = (!project_trimmed.is_empty())
                .then(|| chat::workspace_uri(&project_trimmed).ok())
                .flatten()
                .map(|uri| {
                    let norm_path = chat::workspace_path_from_uri(&uri)
                        .unwrap_or_else(|| project_trimmed.clone());
                    (uri, norm_path)
                });
            let mut guard = state.conversations.lock().await;
            let list = guard.entry(cache_key.clone()).or_default();
            if let Some(existing) = list.iter_mut().find(|c| c.cascade_id == cascade_id) {
                existing.updated_at = Some(now.clone());
                if existing.title.is_empty() {
                    existing.title = fallback_title;
                }
            } else {
                let (workspace_uris, workspace_paths) = match uri_and_path {
                    Some((uri, norm_path)) => (vec![uri], vec![norm_path]),
                    None => (Vec::new(), Vec::new()),
                };
                list.insert(
                    0,
                    chat::ConversationSummary {
                        cascade_id: cascade_id.clone(),
                        title: fallback_title,
                        step_count: 1,
                        status: "running".to_owned(),
                        created_at: Some(now.clone()),
                        updated_at: Some(now),
                        workspace_uris,
                        workspace_paths,
                        project_id: None,
                        archived: false,
                        pinned: false,
                    },
                );
                list.truncate(80);
            }
            if let Ok(path) = conversations_file(&app).await {
                let _ = save_conversations(&path, &guard).await;
            }
        }

        chat::send(
            &session.remote,
            &cascade_id,
            &project_trimmed,
            &model,
            text,
            on_update,
        )
        .await?;
        Ok(cascade_id)
    })
    .await
    .map_err(error)
}

async fn active_cascade(session: &HostSession, project: &str) -> Option<String> {
    session.project_cascades.lock().await.get(project).cloned()
}

#[tauri::command]
async fn swarm_snapshot(
    state: State<'_, AppState>,
    host: String,
    project: String,
) -> CommandResult<swarm::Board> {
    async {
        let session = session(&state, &host).await?;
        match active_cascade(&session, &project).await {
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
    member: String,
) -> CommandResult<Vec<swarm::Entry>> {
    async {
        let session = session(&state, &host).await?;
        let cascade = active_cascade(&session, &project)
            .await
            .context("No project conversation")?;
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
    member: String,
) -> CommandResult<()> {
    async {
        let session = session(&state, &host).await?;
        let cascade = active_cascade(&session, &project)
            .await
            .context("No project conversation")?;
        swarm::stop(&session.remote, &cascade, &member).await
    }
    .await
    .map_err(error)
}

async fn project_session(state: &AppState, host: &str, project: &str) -> Result<Arc<HostSession>> {
    ensure_project(&*state.projects.lock().await, host, project)?;
    session(state, host).await
}

fn ensure_project(projects: &Projects, host: &str, project: &str) -> Result<()> {
    if !projects
        .get(host)
        .is_some_and(|paths| paths.iter().any(|path| path == project))
    {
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
) -> CommandResult<()> {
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
    response: chat::ApprovalResponse,
) -> CommandResult<()> {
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
) -> CommandResult<Vec<chat::FileDiffItem>> {
    let (session, cascade) = require_cascade(&state, &host, &project)
        .await
        .map_err(error)?;
    chat::get_diffs(&session.remote, &cascade, &project)
        .await
        .map_err(error)
}

#[tauri::command]
async fn discard_diff(
    state: State<'_, AppState>,
    host: String,
    project: String,
    uris: Vec<String>,
) -> CommandResult<()> {
    let (session, _) = require_cascade(&state, &host, &project)
        .await
        .map_err(error)?;
    let _mutation = session.file_mutations.lock().await;
    chat::discard_diff(&session.remote, &project, uris)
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
async fn terminal_write(
    state: State<'_, AppState>,
    id: String,
    data: String,
) -> CommandResult<()> {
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
    state
        .terminals
        .resize(&id, cols, rows)
        .await
        .map_err(error)
}

#[tauri::command]
async fn terminal_close(state: State<'_, AppState>, id: String) -> CommandResult<()> {
    state.terminals.close(&id).await.map_err(error)
}

fn main() {
    logging::init();
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            logging::info(&format!("setup config_dir={}", config_dir.display()));
            let (projects, conversations) = tauri::async_runtime::block_on(async {
                fs::create_dir_all(&config_dir).await?;
                let path = config_dir.join("projects.json");
                let projects = match fs::read(path).await {
                    Ok(json) => serde_json::from_slice::<Projects>(&json)
                        .context("Invalid projects.json")?,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => Projects::default(),
                    Err(err) => return Err(anyhow::Error::from(err)),
                };
                let conv_path = config_dir.join("conversations.json");
                let conversations = match fs::read(conv_path).await {
                    Ok(json) => serde_json::from_slice::<ConversationCache>(&json).unwrap_or_default(),
                    Err(_) => ConversationCache::default(),
                };
                Ok((projects, conversations))
            })
            .inspect_err(|err| logging::error(&format!("setup failed: {err:#}")))?;
            app.manage(AppState {
                ssh: ssh::SshStore::new(config_dir.clone()),
                ls: ls::LsManager::new(config_dir),
                hosts: Mutex::new(HashMap::new()),
                projects: Mutex::new(projects),
                conversations: Mutex::new(conversations),
                terminals: terminal::TerminalManager::default(),
            });
            logging::info("setup completed");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_app_log_path,
            log_frontend_error,
            sidebar,
            get_app_settings,
            save_app_settings,
            scan_local_targets,
            save_ssh_host,
            delete_ssh_host,
            test_ssh_host,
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
            list_host_projects,
            connect,
            check_official_conflict,
            stop_official_conflict,
            disconnect,
            host_status,
            upgrade_language_server,
            open_login,
            submit_login,
            model_catalog,
            get_user_quota,
            list_conversations,
            load_conversation,
            update_conversation,
            search_conversations,
            delete_conversation,
            send_message,
            swarm_snapshot,
            swarm_transcript,
            swarm_stop,
            list_project_dir,
            read_project_file,
            save_project_file,
            create_project_entry,
            rename_project_entry,
            delete_project_entry,
            cancel_chat,
            respond_approval,
            get_diffs,
            discard_diff,
            terminal_open,
            terminal_write,
            terminal_resize,
            terminal_close,
        ])
        .build(tauri::generate_context!());
    let app = match result {
        Ok(app) => app,
        Err(err) => {
            logging::error(&format!("fatal tauri build error: {err:#}"));
            panic!("Could not build Antigravity Desktop: {err}");
        }
    };
    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            logging::info("app exiting: gracefully closing active language servers");
            if let Some(state) = app_handle.try_state::<AppState>() {
                tauri::async_runtime::block_on(async {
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
                        let _ = tokio::time::timeout(
                            Duration::from_millis(1200),
                            sess.remote.close(),
                        )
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
}
