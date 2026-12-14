use antigravity_desktop::{chat, remote::Remote, ssh};
use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{AppHandle, Manager, State, ipc::Channel};
use tauri_plugin_opener::OpenerExt;
use tokio::{fs, sync::Mutex};
use uuid::Uuid;

type Projects = BTreeMap<String, Vec<String>>;
type CommandResult<T> = std::result::Result<T, String>;

struct HostSession {
    remote: Remote,
    authorized: Mutex<bool>,
    callback_sent: Mutex<bool>,
    chats: Mutex<HashMap<String, Arc<Mutex<Option<String>>>>>,
}

enum Connection {
    Connecting,
    Open(Arc<HostSession>),
}

#[derive(Default)]
struct AppState {
    hosts: Mutex<HashMap<String, Connection>>,
    projects: Mutex<Projects>,
}

#[derive(Serialize)]
struct Sidebar {
    hosts: Vec<ssh::Host>,
    projects: Projects,
}

#[derive(Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
enum HostStatus {
    Starting,
    SignIn,
    Authorizing,
    Online,
}

fn error(err: anyhow::Error) -> String {
    format!("{err:#}")
}

async fn projects_file(app: &AppHandle) -> Result<PathBuf> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir).await?;
    Ok(dir.join("projects.json"))
}

async fn save(path: &Path, projects: &Projects) -> Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    fs::write(&tmp, serde_json::to_vec_pretty(projects)?).await?;
    if let Err(err) = fs::rename(&tmp, path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err.into());
    }
    Ok(())
}

#[tauri::command]
async fn sidebar(state: State<'_, AppState>) -> CommandResult<Sidebar> {
    Ok(Sidebar {
        hosts: ssh::hosts().await.map_err(error)?,
        projects: state.projects.lock().await.clone(),
    })
}

#[tauri::command]
async fn add_project(
    app: AppHandle,
    state: State<'_, AppState>,
    host: String,
    path: String,
) -> CommandResult<()> {
    async {
        let path = path.trim().to_owned();
        chat::workspace_uri(&path)?;
        if !ssh::hosts().await?.iter().any(|entry| entry.alias == host) {
            bail!("This host is not listed in ~/.ssh/config.");
        }
        let mut projects = state.projects.lock().await;
        let mut next = projects.clone();
        let paths = next.entry(host).or_default();
        if !paths.contains(&path) {
            paths.push(path);
            save(&projects_file(&app).await?, &next).await?;
            *projects = next;
        }
        Ok(())
    }
    .await
    .map_err(error)
}

#[tauri::command]
async fn connect(state: State<'_, AppState>, host: String) -> CommandResult<()> {
    async {
        {
            let mut hosts = state.hosts.lock().await;
            match hosts.get(&host) {
                Some(Connection::Connecting) => bail!("This host is already connecting."),
                Some(Connection::Open(session)) if !session.remote.closed() => return Ok(()),
                _ => {}
            }
            hosts.insert(host.clone(), Connection::Connecting);
        }
        let result = Remote::connect(&host).await;
        let mut hosts = state.hosts.lock().await;
        match result {
            Ok(remote) => {
                hosts.insert(
                    host,
                    Connection::Open(Arc::new(HostSession {
                        remote,
                        authorized: Mutex::new(false),
                        callback_sent: Mutex::new(false),
                        chats: Mutex::new(HashMap::new()),
                    })),
                );
                Ok(())
            }
            Err(err) => {
                hosts.remove(&host);
                Err(err)
            }
        }
    }
    .await
    .map_err(error)
}

async fn session(state: &AppState, host: &str) -> Result<Arc<HostSession>> {
    match state.hosts.lock().await.get(host) {
        Some(Connection::Open(session)) if !session.remote.closed() => Ok(session.clone()),
        _ => bail!("This host is disconnected. Reconnect to start a new session."),
    }
}

#[tauri::command]
async fn disconnect(state: State<'_, AppState>, host: String) -> CommandResult<()> {
    let session = {
        let mut hosts = state.hosts.lock().await;
        if matches!(hosts.get(&host), Some(Connection::Connecting)) {
            return Err("Wait for SSH startup to finish before disconnecting.".into());
        }
        hosts.remove(&host)
    };
    if let Some(Connection::Open(session)) = session {
        session.remote.close().await.map_err(error)?;
    }
    Ok(())
}

#[tauri::command]
async fn host_status(state: State<'_, AppState>, host: String) -> CommandResult<HostStatus> {
    async {
        let session = session(&state, &host).await?;
        let mut authorized = session.authorized.lock().await;
        if *authorized {
            return Ok(HostStatus::Online);
        }
        let submitted = *session.callback_sent.lock().await;
        if !submitted && session.remote.oauth_url().is_some() {
            return Ok(HostStatus::SignIn);
        }
        if session.remote.unary("GetStatus", json!({})).await.is_ok() {
            *authorized = true;
            return Ok(HostStatus::Online);
        }
        if session.remote.closed() {
            bail!("The remote language server stopped. Reconnect to start it again.");
        }
        if submitted {
            Ok(HostStatus::Authorizing)
        } else if session.remote.oauth_url().is_some() {
            Ok(HostStatus::SignIn)
        } else {
            Ok(HostStatus::Starting)
        }
    }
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
        session.remote.submit_callback(&callback).await?;
        *session.callback_sent.lock().await = true;
        Ok(())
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
async fn send_message(
    state: State<'_, AppState>,
    host: String,
    project: String,
    model: String,
    text: String,
    on_update: Channel<chat::ChatEvent>,
) -> CommandResult<()> {
    async {
        if !state
            .projects
            .lock()
            .await
            .get(&host)
            .is_some_and(|paths| paths.contains(&project))
        {
            bail!("This project is not configured for the selected host.");
        }
        let session = session(&state, &host).await?;
        let conversation = session
            .chats
            .lock()
            .await
            .entry(project.clone())
            .or_default()
            .clone();
        let mut cascade = conversation
            .try_lock()
            .context("This project already has a message in progress")?;
        if cascade.is_none() {
            *cascade = Some(chat::start(&session.remote, &project).await?);
        }
        chat::send(
            &session.remote,
            cascade.as_deref().unwrap(),
            &model,
            text,
            on_update,
        )
        .await
    }
    .await
    .map_err(error)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let projects = tauri::async_runtime::block_on(async {
                let path = projects_file(app.handle()).await?;
                match fs::read(path).await {
                    Ok(json) => Ok(serde_json::from_slice::<Projects>(&json)
                        .context("Invalid projects.json")?),
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        Ok(Projects::default())
                    }
                    Err(err) => Err(anyhow::Error::from(err)),
                }
            })?;
            app.manage(AppState {
                projects: Mutex::new(projects),
                ..Default::default()
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sidebar,
            add_project,
            connect,
            disconnect,
            host_status,
            open_login,
            submit_login,
            model_catalog,
            send_message,
        ])
        .run(tauri::generate_context!())
        .expect("Could not run Antigravity Desktop");
}
