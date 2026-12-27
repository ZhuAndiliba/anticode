//! AntiCode Remote Workspace (Desktop <-> Desktop over TLS 1.3 WebSocket).
//!
//! Architecture:
//! - Home AntiCode enables the encrypted gateway (`bind_host:port`, TLS 1.3 self-signed cert
//!   with SHA-256 fingerprint pinning, one-time pairing code + per-client hashed device tokens).
//! - Company AntiCode connects with `IP:port` + pairing code (or pasted `anticode://connect?d=...`
//!   invite) and transparently proxies frontend `invoke` + streaming `Channel` calls to the
//!   home backend while keeping UI rendering 100% native on the company machine.
//! - Protocol reserves a dedicated binary channel with congestion dropping for Phase 2 browser
//!   tab screencast frames so control RPCs (chat/files/terminal) are never blocked.

pub mod crypto;
pub mod protocol;
pub mod store;

use anyhow::{Context, Result, bail};
use crypto::{
    HostTlsIdentity, build_pinned_tls_connector, build_tls_acceptor, constant_time_eq_str,
    generate_pairing_code, load_or_create_host_tls, normalize_fingerprint, normalize_pairing_code,
    random_token_b64, sha256_hex,
};
use futures_util::{SinkExt, StreamExt};
use protocol::{
    BINARY_HEADER_BYTES, BinaryChannelKind, BinaryPacket, ClientMessage, ConnectionInvite,
    DEFAULT_REMOTE_PORT, LatestFrameSlot, LatestRawFrameSlot, MAX_TCP_TUNNEL_CHUNK_BYTES,
    PROTOCOL_VERSION, ServerMessage, TcpTunnelFrame, WorkspaceHandoffSnapshot,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    future::Future,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use store::{
    PersistedRemoteWorkspace, RemoteHostConfig, RemoteStartupMode, SavedRemoteProfile,
    TrustedClientDevice, load_store, save_store,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, RwLock, mpsc, oneshot, watch},
};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

use crate::mobile_link::pairing::{
    default_host_device_name, desktop_system_label, now_epoch_ms,
};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type StatusCallback = Arc<dyn Fn() + Send + Sync>;
pub type RemoteEventCallback = Arc<dyn Fn(String, Value) + Send + Sync>;
pub type BlockedPortChecker = Arc<dyn Fn(u16) -> bool + Send + Sync>;

const PAIR_CODE_TTL_MS: u64 = 10 * 60 * 1000;
const MAX_PAIR_ATTEMPTS: u32 = 5;
const MAX_MEDIA_QUEUE: usize = 2;
const MAX_BINARY_QUEUE: usize = 64;
const MAX_CONCURRENT_TCP_TUNNELS: usize = 64;
const MAX_PENDING_MEDIA_STREAMS: usize = 8;
const PENDING_MEDIA_FRAME_TTL_MS: u64 = 5_000;

type ClientMediaSlotMap = Arc<Mutex<HashMap<u32, Arc<LatestFrameSlot>>>>;
type ClientMediaTarget = (ClientMediaSlotMap, mpsc::Sender<BinaryPacket>);

/// Routes incoming remote RPC calls into the host's Tauri `AppState` handlers.
pub trait RemoteCommandDispatcher: Send + Sync {
    fn dispatch(
        &self,
        command: String,
        args: Value,
        stream_tx: Option<mpsc::UnboundedSender<Value>>,
    ) -> BoxFuture<'_, Result<Value>>;
}

/// Transport-level handler for incoming `BinaryChannelKind::MediaInput` packets from remote clients.
/// Named strictly by capability (never coupled to browser internals).
pub trait RemoteBinaryHandler: Send + Sync {
    fn on_media_input(&self, client_id: String, packet: BinaryPacket) -> BoxFuture<'_, ()>;
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTcpForwardView {
    pub remote_port: u16,
    pub local_port: u16,
    pub local_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveInviteView {
    pub code: String,
    pub uri: String,
    pub address: String,
    pub fingerprint: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedRemoteClientView {
    pub id: String,
    pub name: String,
    pub system: String,
    pub remote_ip: String,
    pub connected_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteClientSessionView {
    pub connected: bool,
    pub profile_id: String,
    pub host_id: String,
    pub host_name: String,
    pub address: String,
    pub fingerprint: String,
    pub app_version: String,
    pub connected_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRemoteProfileView {
    pub id: String,
    pub host_id: String,
    pub name: String,
    pub address: String,
    pub fingerprint: String,
    pub last_connected_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceStatus {
    pub host_enabled: bool,
    /// `"offline"` | `"listening"` | `"error"`
    pub host_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_error: Option<String>,
    pub host_id: String,
    pub host_name: String,
    pub listen_port: u16,
    pub fingerprint: String,
    pub local_addrs: Vec<String>,
    pub host_config: RemoteHostConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_invite: Option<ActiveInviteView>,
    pub trusted_clients: Vec<TrustedClientDevice>,
    pub connected_clients: Vec<ConnectedRemoteClientView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_session: Option<RemoteClientSessionView>,
    pub saved_profiles: Vec<SavedRemoteProfileView>,
    pub startup_mode: RemoteStartupMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_target: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConnectInput {
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub invite_uri: Option<String>,
    #[serde(default)]
    pub address: Option<String>,
    #[serde(default)]
    pub pair_code: Option<String>,
    #[serde(default)]
    pub fingerprint: Option<String>,
    #[serde(default)]
    pub client_name: Option<String>,
}

struct ActivePairingCode {
    code_display: String,
    code_norm: String,
    expires_at_ms: u64,
    attempts: u32,
}

struct ConnectedClientHandle {
    id: String,
    name: String,
    system: String,
    remote_ip: String,
    connected_at_ms: u64,
    control_tx: mpsc::UnboundedSender<ServerMessage>,
    binary_tx: mpsc::Sender<BinaryPacket>,
    media_tx: mpsc::Sender<BinaryPacket>,
    media_slots: ClientMediaSlotMap,
    close_tx: watch::Sender<bool>,
}

struct RunningServer {
    bound_port: u16,
    stop_tx: watch::Sender<bool>,
}

struct ClientTcpConnState {
    open_tx: Option<oneshot::Sender<Result<()>>>,
    data_tx: mpsc::Sender<Vec<u8>>,
}

struct RunningClientTcpForward {
    view: RemoteTcpForwardView,
    stop_tx: watch::Sender<bool>,
}

struct PendingEarlyMediaFrame {
    raw: Vec<u8>,
    received_at_ms: u64,
}

struct ActiveRemoteClient {
    view: RemoteClientSessionView,
    tx: mpsc::UnboundedSender<ClientMessage>,
    binary_tx: mpsc::Sender<BinaryPacket>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
    streams: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>>,
    media_streams: Arc<Mutex<HashMap<u32, Arc<LatestRawFrameSlot>>>>,
    pending_media_frames: Arc<Mutex<HashMap<u32, PendingEarlyMediaFrame>>>,
    tcp_conns: Arc<Mutex<HashMap<u32, ClientTcpConnState>>>,
    tcp_forwards: Arc<Mutex<HashMap<u16, RunningClientTcpForward>>>,
    next_id: AtomicU64,
    next_conn_id: AtomicU32,
    close_tx: watch::Sender<bool>,
}

struct InnerState {
    loaded: bool,
    persisted: PersistedRemoteWorkspace,
    tls: Option<HostTlsIdentity>,
    host_status: String,
    host_error: Option<String>,
    active_pair: Option<ActivePairingCode>,
    server: Option<RunningServer>,
    connected_clients: HashMap<String, ConnectedClientHandle>,
    active_client: Option<Arc<ActiveRemoteClient>>,
}

pub struct RemoteWorkspaceManager {
    config_dir: PathBuf,
    dispatcher: RwLock<Option<Arc<dyn RemoteCommandDispatcher>>>,
    binary_handler: RwLock<Option<Arc<dyn RemoteBinaryHandler>>>,
    blocked_port_checker: RwLock<Option<BlockedPortChecker>>,
    on_status_change: RwLock<Option<StatusCallback>>,
    on_remote_event: RwLock<Option<RemoteEventCallback>>,
    connected_client_count: Arc<AtomicUsize>,
    inner: Mutex<InnerState>,
}

impl RemoteWorkspaceManager {
    pub fn new(config_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            config_dir,
            dispatcher: RwLock::new(None),
            binary_handler: RwLock::new(None),
            blocked_port_checker: RwLock::new(None),
            on_status_change: RwLock::new(None),
            on_remote_event: RwLock::new(None),
            connected_client_count: Arc::new(AtomicUsize::new(0)),
            inner: Mutex::new(InnerState {
                loaded: false,
                persisted: PersistedRemoteWorkspace::default(),
                tls: None,
                host_status: "offline".to_owned(),
                host_error: None,
                active_pair: None,
                server: None,
                connected_clients: HashMap::new(),
                active_client: None,
            }),
        })
    }

    pub fn connected_client_count_handle(&self) -> Arc<AtomicUsize> {
        Arc::clone(&self.connected_client_count)
    }

    pub async fn set_binary_handler(&self, handler: Option<Arc<dyn RemoteBinaryHandler>>) {
        *self.binary_handler.write().await = handler;
    }

    pub async fn set_blocked_port_checker(&self, checker: Option<BlockedPortChecker>) {
        *self.blocked_port_checker.write().await = checker;
    }

    async fn is_host_local_port_blocked(&self, port: u16) -> bool {
        if port == 0 || port == DEFAULT_REMOTE_PORT {
            return true;
        }
        let bound_port = self
            .inner
            .lock()
            .await
            .server
            .as_ref()
            .map(|s| s.bound_port);
        if bound_port == Some(port) {
            return true;
        }
        if let Some(checker) = self.blocked_port_checker.read().await.clone()
            && checker(port)
        {
            return true;
        }
        false
    }

    pub async fn attach(
        self: &Arc<Self>,
        dispatcher: Arc<dyn RemoteCommandDispatcher>,
        on_status_change: Option<StatusCallback>,
        on_remote_event: Option<RemoteEventCallback>,
    ) {
        *self.dispatcher.write().await = Some(dispatcher);
        *self.on_status_change.write().await = on_status_change;
        *self.on_remote_event.write().await = on_remote_event;
        if let Err(err) = self.ensure_loaded().await {
            crate::logging::error(&format!("remote_workspace load failed: {err:#}"));
            return;
        }
        let auto_start = self.inner.lock().await.persisted.host_config.enabled;
        if auto_start
            && let Err(err) = self.start_host_server().await
        {
            crate::logging::error(&format!("remote_workspace auto-start failed: {err:#}"));
        }
    }

    async fn notify_ui(&self) {
        if let Some(cb) = self.on_status_change.read().await.clone() {
            cb();
        }
    }

    pub async fn ensure_loaded(&self) -> Result<()> {
        {
            if self.inner.lock().await.loaded {
                return Ok(());
            }
        }
        let persisted = load_store(&self.config_dir).await?;
        let tls = load_or_create_host_tls(&self.config_dir).await?;
        let mut inner = self.inner.lock().await;
        if !inner.loaded {
            inner.persisted = persisted;
            inner.tls = Some(tls);
            inner.loaded = true;
        }
        Ok(())
    }

    async fn persist_locked(&self, inner: &InnerState) -> Result<()> {
        save_store(&self.config_dir, &inner.persisted).await
    }

    pub async fn status(self: &Arc<Self>) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        let mut inner = self.inner.lock().await;
        if inner
            .active_pair
            .as_ref()
            .is_some_and(|p| now_epoch_ms() >= p.expires_at_ms)
        {
            inner.active_pair = None;
        }
        let listen_port = inner
            .server
            .as_ref()
            .map(|s| s.bound_port)
            .unwrap_or(inner.persisted.host_config.port);
        let fingerprint = inner
            .tls
            .as_ref()
            .map(|t| t.fingerprint.clone())
            .unwrap_or_default();
        let local_addrs = discover_local_tcp_addrs(listen_port);
        let preferred_addr = preferred_invite_addr(&inner.persisted.host_config, &local_addrs, listen_port);
        let host_name = inner.persisted.host_config.effective_host_name();

        let active_invite = inner.active_pair.as_ref().and_then(|p| {
            let invite = ConnectionInvite {
                v: PROTOCOL_VERSION,
                name: host_name.clone(),
                addr: preferred_addr.clone(),
                fp: fingerprint.clone(),
                code: p.code_display.clone(),
                x: p.expires_at_ms / 1000,
            };
            let uri = invite.to_uri().ok()?;
            Some(ActiveInviteView {
                code: p.code_display.clone(),
                uri,
                address: preferred_addr.clone(),
                fingerprint: fingerprint.clone(),
                expires_at_ms: p.expires_at_ms,
            })
        });

        let connected_clients: Vec<ConnectedRemoteClientView> = inner
            .connected_clients
            .values()
            .map(|c| ConnectedRemoteClientView {
                id: c.id.clone(),
                name: c.name.clone(),
                system: c.system.clone(),
                remote_ip: c.remote_ip.clone(),
                connected_at_ms: c.connected_at_ms,
            })
            .collect();

        let saved_profiles: Vec<SavedRemoteProfileView> = inner
            .persisted
            .saved_profiles
            .iter()
            .map(|p| SavedRemoteProfileView {
                id: p.id.clone(),
                host_id: p.host_id.clone(),
                name: p.name.clone(),
                address: p.address.clone(),
                fingerprint: p.fingerprint.clone(),
                last_connected_ms: p.last_connected_ms,
            })
            .collect();

        Ok(RemoteWorkspaceStatus {
            host_enabled: inner.persisted.host_config.enabled,
            host_status: inner.host_status.clone(),
            host_error: inner.host_error.clone(),
            host_id: inner.persisted.host_id.clone(),
            host_name,
            listen_port,
            fingerprint,
            local_addrs,
            host_config: inner.persisted.host_config.clone(),
            active_invite,
            trusted_clients: inner.persisted.trusted_clients.clone(),
            connected_clients,
            client_session: inner.active_client.as_ref().map(|c| c.view.clone()),
            saved_profiles,
            startup_mode: inner.persisted.startup_mode,
            last_target: inner.persisted.last_target.clone(),
        })
    }

    pub async fn update_host_config(
        self: &Arc<Self>,
        new_config: RemoteHostConfig,
    ) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        let normalized = new_config.normalized();
        let (was_enabled, restart_needed) = {
            let mut inner = self.inner.lock().await;
            let was_enabled = inner.persisted.host_config.enabled;
            let restart_needed = inner.persisted.host_config.port != normalized.port
                || inner.persisted.host_config.bind_host != normalized.bind_host;
            inner.persisted.host_config = normalized.clone();
            self.persist_locked(&inner).await?;
            (was_enabled, restart_needed)
        };

        if normalized.enabled {
            if !was_enabled || restart_needed {
                self.stop_host_server().await;
                if let Err(err) = self.start_host_server().await {
                    let mut inner = self.inner.lock().await;
                    inner.host_status = "error".to_owned();
                    inner.host_error = Some(format!("{err:#}"));
                }
            }
        } else if was_enabled {
            self.stop_host_server().await;
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn create_pairing_invite(self: &Arc<Self>) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        let need_start = {
            let mut inner = self.inner.lock().await;
            if !inner.persisted.host_config.enabled {
                inner.persisted.host_config.enabled = true;
                self.persist_locked(&inner).await?;
            }
            inner.server.is_none()
        };
        if need_start {
            self.start_host_server().await?;
        }
        let code_display = generate_pairing_code()?;
        let code_norm = normalize_pairing_code(&code_display);
        {
            let mut inner = self.inner.lock().await;
            inner.active_pair = Some(ActivePairingCode {
                code_display,
                code_norm,
                expires_at_ms: now_epoch_ms() + PAIR_CODE_TTL_MS,
                attempts: 0,
            });
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn cancel_pairing_invite(self: &Arc<Self>) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        self.inner.lock().await.active_pair = None;
        self.notify_ui().await;
        self.status().await
    }

    pub async fn revoke_client(self: &Arc<Self>, client_id: &str) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        let kicked = {
            let mut inner = self.inner.lock().await;
            inner.persisted.trusted_clients.retain(|c| c.id != client_id);
            self.persist_locked(&inner).await?;
            let removed = inner.connected_clients.remove(client_id);
            self.connected_client_count
                .store(inner.connected_clients.len(), Ordering::SeqCst);
            removed
        };
        if let Some(conn) = kicked {
            let _ = conn.close_tx.send(true);
        }
        self.notify_ui().await;
        self.status().await
    }

    /// Gently disconnects one specific online remote client (`Some(id)`) or all currently online
    /// remote clients (`None`) WITHOUT deleting `trusted_clients`, so previously paired devices
    /// can reconnect later without re-pairing.
    pub async fn disconnect_client(
        self: &Arc<Self>,
        client_id: Option<&str>,
    ) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        let target_id = client_id.map(str::trim).filter(|s| !s.is_empty());
        let disconnected: Vec<ConnectedClientHandle> = {
            let mut inner = self.inner.lock().await;
            let list = match target_id {
                Some(id) => inner.connected_clients.remove(id).into_iter().collect(),
                None => inner
                    .connected_clients
                    .drain()
                    .map(|(_, handle)| handle)
                    .collect(),
            };
            self.connected_client_count
                .store(inner.connected_clients.len(), Ordering::SeqCst);
            list
        };
        for conn in disconnected {
            let _ = conn.close_tx.send(true);
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn get_handoff_snapshot(&self) -> Result<Option<WorkspaceHandoffSnapshot>> {
        self.ensure_loaded().await?;
        let inner = self.inner.lock().await;
        if !inner.persisted.host_config.allow_snapshot_handoff {
            return Ok(None);
        }
        Ok(inner.persisted.handoff_snapshot.clone())
    }

    pub async fn save_handoff_snapshot(&self, mut snapshot: WorkspaceHandoffSnapshot) -> Result<()> {
        self.ensure_loaded().await?;
        snapshot.updated_at_ms = now_epoch_ms();
        let mut inner = self.inner.lock().await;
        if !inner.persisted.host_config.allow_snapshot_handoff {
            return Ok(());
        }
        inner.persisted.handoff_snapshot = Some(snapshot);
        self.persist_locked(&inner).await
    }

    pub async fn start_host_server(self: &Arc<Self>) -> Result<()> {
        self.ensure_loaded().await?;
        self.stop_host_server().await;

        let (bind_addr, tls) = {
            let inner = self.inner.lock().await;
            let tls = inner
                .tls
                .clone()
                .context("Host TLS certificate not initialized")?;
            let addr = format!(
                "{}:{}",
                inner.persisted.host_config.bind_host, inner.persisted.host_config.port
            );
            (addr, tls)
        };

        let acceptor = build_tls_acceptor(&tls)?;
        let listener = TcpListener::bind(&bind_addr)
            .await
            .with_context(|| format!("无法监听远程工作区端口 {bind_addr}（端口可能被占用）。"))?;
        let bound_port = listener.local_addr()?.port();
        let (stop_tx, mut stop_rx) = watch::channel(false);

        {
            let mut inner = self.inner.lock().await;
            inner.host_status = "listening".to_owned();
            inner.host_error = None;
            inner.server = Some(RunningServer {
                bound_port,
                stop_tx,
            });
        }

        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() { break; }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, peer_addr)) = accepted else { break };
                        let mgr_conn = Arc::clone(&mgr);
                        let acc = acceptor.clone();
                        tokio::spawn(async move {
                            mgr_conn.handle_host_connection(stream, peer_addr, acc).await;
                        });
                    }
                }
            }
        });

        self.notify_ui().await;
        Ok(())
    }

    pub async fn stop_host_server(&self) {
        let (server, clients) = {
            let mut inner = self.inner.lock().await;
            inner.host_status = "offline".to_owned();
            inner.host_error = None;
            inner.active_pair = None;
            let clients = std::mem::take(&mut inner.connected_clients);
            self.connected_client_count.store(0, Ordering::SeqCst);
            (inner.server.take(), clients)
        };
        if let Some(s) = server {
            let _ = s.stop_tx.send(true);
        }
        for (_, c) in clients {
            let _ = c.close_tx.send(true);
        }
    }

    pub async fn broadcast_host_event(&self, event: &str, payload: Value) {
        let inner = self.inner.lock().await;
        for client in inner.connected_clients.values() {
            let _ = client.control_tx.send(ServerMessage::Event {
                event: event.to_owned(),
                payload: payload.clone(),
            });
        }
    }

    /// Pushes a droppable `BinaryChannelKind::MediaFrame` packet to a specific connected client
    /// via its per-stream `LatestFrameSlot` (drop-oldest on congestion, never blocks control RPCs).
    /// Returns `true` if queued to the client, `false` if client is not connected.
    pub async fn send_media_frame_to_client(&self, client_id: &str, pkt: BinaryPacket) -> bool {
        let target = {
            let inner = self.inner.lock().await;
            inner
                .connected_clients
                .get(client_id)
                .map(|c| (Arc::clone(&c.media_slots), c.media_tx.clone()))
        };
        let Some((slots, media_tx)) = target else {
            return false;
        };
        push_to_client_media_slot(&slots, &media_tx, pkt).await;
        true
    }

    /// Broadcasts a droppable `BinaryChannelKind::MediaFrame` packet to all connected clients.
    /// Returns the number of active connected clients delivered to (`0` means no remote clients online).
    pub async fn broadcast_media_frame(&self, pkt: BinaryPacket) -> usize {
        let targets: Vec<ClientMediaTarget> = {
            let inner = self.inner.lock().await;
            inner
                .connected_clients
                .values()
                .map(|c| (Arc::clone(&c.media_slots), c.media_tx.clone()))
                .collect()
        };
        let delivered = targets.len();
        for (slots, media_tx) in targets {
            push_to_client_media_slot(&slots, &media_tx, pkt.clone()).await;
        }
        delivered
    }

    /// Sends a reliable binary packet (e.g. `BinaryBlob`) to a specific connected client.
    pub async fn send_binary_to_client(&self, client_id: &str, pkt: BinaryPacket) -> Result<()> {
        let tx = {
            let inner = self.inner.lock().await;
            inner
                .connected_clients
                .get(client_id)
                .map(|c| c.binary_tx.clone())
        }
        .context("目标远程客户端未连接。")?;
        tx.send(pkt)
            .await
            .map_err(|_| anyhow::anyhow!("目标远程客户端连接已关闭。"))
    }

    async fn handle_host_connection(
        self: &Arc<Self>,
        stream: TcpStream,
        peer_addr: SocketAddr,
        acceptor: tokio_rustls::TlsAcceptor,
    ) {
        let Ok(Ok(tls_stream)) = tokio::time::timeout(Duration::from_secs(10), acceptor.accept(stream)).await else {
            return;
        };
        let Ok(Ok(ws)) = tokio::time::timeout(
            Duration::from_secs(10),
            tokio_tungstenite::accept_async(tls_stream),
        )
        .await
        else {
            return;
        };

        let (mut ws_sink, mut ws_stream) = ws.split();

        // Step 1: Must receive Hello within 10s
        let first_msg = tokio::time::timeout(Duration::from_secs(10), ws_stream.next()).await;
        let Ok(Some(Ok(WsMessage::Text(hello_text)))) = first_msg else {
            return;
        };
        let Ok(ClientMessage::Hello {
            version,
            client_name,
            system,
            pair_code,
            token,
        }) = serde_json::from_str::<ClientMessage>(&hello_text)
        else {
            let _ = send_ws_server(
                &mut ws_sink,
                &ServerMessage::HelloErr {
                    code: "bad_hello".into(),
                    message: "无效的握手请求。".into(),
                },
            )
            .await;
            return;
        };
        if version != PROTOCOL_VERSION {
            let _ = send_ws_server(
                &mut ws_sink,
                &ServerMessage::HelloErr {
                    code: "version_mismatch".into(),
                    message: format!("协议版本不匹配（服务端 v{PROTOCOL_VERSION}，客户端 v{version}）。"),
                },
            )
            .await;
            return;
        }

        let remote_ip = peer_addr.ip().to_string();
        let auth_res = self
            .authenticate_client(client_name, system, pair_code, token, remote_ip.clone())
            .await;
        let (client_id, clean_name, clean_system, hello_ok) = match auth_res {
            Ok(ok) => ok,
            Err((code, message)) => {
                let _ = send_ws_server(&mut ws_sink, &ServerMessage::HelloErr { code, message }).await;
                return;
            }
        };

        if send_ws_server(&mut ws_sink, &hello_ok).await.is_err() {
            return;
        }

        let (control_tx, mut control_rx) = mpsc::unbounded_channel::<ServerMessage>();
        let (binary_tx, mut binary_rx) = mpsc::channel::<BinaryPacket>(MAX_BINARY_QUEUE);
        let (media_tx, mut media_rx) = mpsc::channel::<BinaryPacket>(MAX_MEDIA_QUEUE);
        let media_slots: Arc<Mutex<HashMap<u32, Arc<LatestFrameSlot>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (close_tx, mut close_rx) = watch::channel(false);
        let close_tx_id = close_tx.clone();
        let mut reader_close_rx = close_rx.clone();

        {
            let mut inner = self.inner.lock().await;
            if let Some(prev) = inner.connected_clients.remove(&client_id) {
                let _ = prev.close_tx.send(true);
            }
            inner.connected_clients.insert(
                client_id.clone(),
                ConnectedClientHandle {
                    id: client_id.clone(),
                    name: clean_name,
                    system: clean_system,
                    remote_ip,
                    connected_at_ms: now_epoch_ms(),
                    control_tx: control_tx.clone(),
                    binary_tx: binary_tx.clone(),
                    media_tx,
                    media_slots: Arc::clone(&media_slots),
                    close_tx,
                },
            );
            self.connected_client_count
                .store(inner.connected_clients.len(), Ordering::SeqCst);
        }
        self.notify_ui().await;

        // Writer loop strictly prioritizes control frames > reliable binary tunnels > droppable media frames
        let mut writer_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = close_rx.changed() => {
                        if *close_rx.borrow() {
                            let _ = ws_sink.send(WsMessage::Close(None)).await;
                            break;
                        }
                    }
                    maybe_ctrl = control_rx.recv() => {
                        let Some(msg) = maybe_ctrl else { break };
                        if send_ws_server(&mut ws_sink, &msg).await.is_err() {
                            break;
                        }
                    }
                    maybe_bin = binary_rx.recv() => {
                        let Some(pkt) = maybe_bin else { break };
                        if ws_sink.send(WsMessage::Binary(pkt.encode().into())).await.is_err() {
                            break;
                        }
                    }
                    maybe_media = media_rx.recv() => {
                        let Some(pkt) = maybe_media else { break };
                        if ws_sink.send(WsMessage::Binary(pkt.encode().into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let active_streams: Arc<Mutex<HashMap<String, tokio::task::JoinHandle<()>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let host_tunnels: Arc<Mutex<HashMap<u32, mpsc::Sender<Vec<u8>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        loop {
            let frame = tokio::select! {
                biased;
                _ = reader_close_rx.changed() => {
                    if *reader_close_rx.borrow() {
                        break;
                    }
                    continue;
                }
                next_msg = ws_stream.next() => match next_msg {
                    Some(Ok(frame)) => frame,
                    _ => break,
                },
            };
            match frame {
                WsMessage::Text(txt) => {
                    if txt.len() > protocol::MAX_CONTROL_FRAME_BYTES {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<ClientMessage>(&txt) else {
                        continue;
                    };
                    match msg {
                        ClientMessage::Ping { ts } => {
                            let _ = control_tx.send(ServerMessage::Pong { ts });
                        }
                        ClientMessage::CancelStream { stream_id } => {
                            if let Some(h) = active_streams.lock().await.remove(&stream_id) {
                                h.abort();
                            }
                        }
                        ClientMessage::Invoke {
                            id,
                            command,
                            args,
                            stream_id,
                        } => {
                            let mgr = Arc::clone(self);
                            let tx = control_tx.clone();
                            let streams_ref = Arc::clone(&active_streams);
                            let sid_for_map = stream_id.clone();
                            let handle = tokio::spawn(async move {
                                let dispatcher = mgr.dispatcher.read().await.clone();
                                let Some(dispatcher) = dispatcher else {
                                    let _ = tx.send(ServerMessage::Result {
                                        id,
                                        ok: false,
                                        data: None,
                                        error: Some("宿主机后端尚未就绪。".into()),
                                    });
                                    return;
                                };
                                let stream_tx = stream_id.as_ref().map(|sid| {
                                    let (stx, mut srx) = mpsc::unbounded_channel::<Value>();
                                    let tx_chunk = tx.clone();
                                    let sid_owned = sid.clone();
                                    let streams_cleanup = Arc::clone(&streams_ref);
                                    tokio::spawn(async move {
                                        while let Some(payload) = srx.recv().await {
                                            if tx_chunk
                                                .send(ServerMessage::StreamChunk {
                                                    stream_id: sid_owned.clone(),
                                                    payload,
                                                })
                                                .is_err()
                                            {
                                                break;
                                            }
                                        }
                                        let _ = tx_chunk.send(ServerMessage::StreamEnd {
                                            stream_id: sid_owned.clone(),
                                            error: None,
                                        });
                                        streams_cleanup.lock().await.remove(&sid_owned);
                                    });
                                    stx
                                });

                                match dispatcher.dispatch(command, args, stream_tx).await {
                                    Ok(data) => {
                                        let _ = tx.send(ServerMessage::Result {
                                            id,
                                            ok: true,
                                            data: Some(data),
                                            error: None,
                                        });
                                    }
                                    Err(err) => {
                                        let msg = format!("{err:#}");
                                        let _ = tx.send(ServerMessage::Result {
                                            id,
                                            ok: false,
                                            data: None,
                                            error: Some(msg),
                                        });
                                    }
                                }
                            });
                            if let Some(sid) = sid_for_map {
                                active_streams.lock().await.insert(sid, handle);
                            }
                        }
                        ClientMessage::Hello { .. } => {}
                    }
                }
                WsMessage::Binary(bytes) => {
                    let Ok(pkt) = BinaryPacket::decode(bytes.as_ref()) else {
                        continue;
                    };
                    match pkt.kind {
                        BinaryChannelKind::MediaInput => {
                            if let Some(handler) = self.binary_handler.read().await.clone() {
                                let cid = client_id.clone();
                                tokio::spawn(async move {
                                    handler.on_media_input(cid, pkt).await;
                                });
                            }
                        }
                        BinaryChannelKind::BinaryBlob => {
                            let Ok(frame) = TcpTunnelFrame::decode(&pkt.payload) else {
                                continue;
                            };
                            let conn_id = pkt.stream_id;
                            match frame {
                                TcpTunnelFrame::Open { target_port } => {
                                    let mgr = Arc::clone(self);
                                    let btx = binary_tx.clone();
                                    let tunnels = Arc::clone(&host_tunnels);
                                    tokio::spawn(async move {
                                        if mgr.is_host_local_port_blocked(target_port).await {
                                            let _ = btx
                                                .send(
                                                    TcpTunnelFrame::Close {
                                                        reason: format!(
                                                            "安全策略禁止转发宿主机控制面端口 :{target_port}"
                                                        ),
                                                    }
                                                    .to_binary_packet(conn_id, 0),
                                                )
                                                .await;
                                            return;
                                        }
                                        {
                                            let guard = tunnels.lock().await;
                                            if guard.len() >= MAX_CONCURRENT_TCP_TUNNELS {
                                                let _ = btx
                                                    .send(
                                                        TcpTunnelFrame::Close {
                                                            reason: "远程端口转发并发连接已达上限。".into(),
                                                        }
                                                        .to_binary_packet(conn_id, 0),
                                                    )
                                                    .await;
                                                return;
                                            }
                                        }
                                        let connect_res = tokio::time::timeout(
                                            Duration::from_secs(5),
                                            TcpStream::connect(("127.0.0.1", target_port)),
                                        )
                                        .await;
                                        let tcp = match connect_res {
                                            Ok(Ok(stream)) => stream,
                                            Ok(Err(err)) => {
                                                let _ = btx
                                                    .send(
                                                        TcpTunnelFrame::Close {
                                                            reason: format!(
                                                                "无法连接宿主机 127.0.0.1:{target_port}：{err}"
                                                            ),
                                                        }
                                                        .to_binary_packet(conn_id, 0),
                                                    )
                                                    .await;
                                                return;
                                            }
                                            Err(_) => {
                                                let _ = btx
                                                    .send(
                                                        TcpTunnelFrame::Close {
                                                            reason: format!(
                                                                "连接宿主机 127.0.0.1:{target_port} 超时。"
                                                            ),
                                                        }
                                                        .to_binary_packet(conn_id, 0),
                                                    )
                                                    .await;
                                                return;
                                            }
                                        };
                                        let _ = tcp.set_nodelay(true);
                                        let (mut rd, mut wr) = tcp.into_split();
                                        let (wtx, mut wrx) = mpsc::channel::<Vec<u8>>(32);
                                        tunnels.lock().await.insert(conn_id, wtx);

                                        if btx
                                            .send(TcpTunnelFrame::OpenOk.to_binary_packet(conn_id, 0))
                                            .await
                                            .is_err()
                                        {
                                            tunnels.lock().await.remove(&conn_id);
                                            return;
                                        }

                                        let writer_handle = tokio::spawn(async move {
                                            while let Some(chunk) = wrx.recv().await {
                                                if wr.write_all(&chunk).await.is_err() {
                                                    break;
                                                }
                                            }
                                            let _ = wr.shutdown().await;
                                        });

                                        let mut buf = vec![0u8; MAX_TCP_TUNNEL_CHUNK_BYTES];
                                        let mut seq: u32 = 1;
                                        loop {
                                            match rd.read(&mut buf).await {
                                                Ok(0) => break,
                                                Ok(n) => {
                                                    let pkt = TcpTunnelFrame::Data(buf[..n].to_vec())
                                                        .to_binary_packet(conn_id, seq);
                                                    seq = seq.wrapping_add(1).max(1);
                                                    if btx.send(pkt).await.is_err() {
                                                        break;
                                                    }
                                                }
                                                Err(_) => break,
                                            }
                                        }

                                        tunnels.lock().await.remove(&conn_id);
                                        writer_handle.abort();
                                        let _ = btx
                                            .send(
                                                TcpTunnelFrame::Close {
                                                    reason: String::new(),
                                                }
                                                .to_binary_packet(conn_id, seq),
                                            )
                                            .await;
                                    });
                                }
                                TcpTunnelFrame::Data(chunk) => {
                                    let wtx = host_tunnels.lock().await.get(&conn_id).cloned();
                                    if let Some(tx) = wtx
                                        && tx.send(chunk).await.is_err()
                                    {
                                        host_tunnels.lock().await.remove(&conn_id);
                                    }
                                }
                                TcpTunnelFrame::Close { .. } => {
                                    host_tunnels.lock().await.remove(&conn_id);
                                }
                                TcpTunnelFrame::OpenOk => {}
                            }
                        }
                        BinaryChannelKind::MediaFrame => {}
                    }
                }
                WsMessage::Close(_) => break,
                _ => {}
            }
        }

        for (_, h) in active_streams.lock().await.drain() {
            h.abort();
        }
        for (_, slot) in media_slots.lock().await.drain() {
            slot.close();
        }
        host_tunnels.lock().await.clear();
        if tokio::time::timeout(Duration::from_millis(200), &mut writer_task)
            .await
            .is_err()
        {
            writer_task.abort();
        }
        {
            let mut inner = self.inner.lock().await;
            if inner
                .connected_clients
                .get(&client_id)
                .is_some_and(|cur| cur.close_tx.same_channel(&close_tx_id))
            {
                inner.connected_clients.remove(&client_id);
            }
            self.connected_client_count
                .store(inner.connected_clients.len(), Ordering::SeqCst);
        }
        self.notify_ui().await;
    }

    async fn authenticate_client(
        &self,
        client_name: String,
        system: String,
        pair_code: Option<String>,
        token: Option<String>,
        remote_ip: String,
    ) -> std::result::Result<(String, String, String, ServerMessage), (String, String)> {
        let clean_name = if client_name.trim().is_empty() {
            "远端 AntiCode".to_owned()
        } else {
            client_name.trim().chars().take(64).collect()
        };
        let clean_system = system.trim().chars().take(64).collect::<String>();
        let now = now_epoch_ms();

        let mut inner = self.inner.lock().await;
        let host_id = inner.persisted.host_id.clone();
        let host_name = inner.persisted.host_config.effective_host_name();
        let fingerprint = inner
            .tls
            .as_ref()
            .map(|t| t.fingerprint.clone())
            .unwrap_or_default();

        // Path 1: Returning trusted device with token
        if let Some(raw_token) = token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let hash = sha256_hex(raw_token.as_bytes());
            if let Some(dev) = inner
                .persisted
                .trusted_clients
                .iter_mut()
                .find(|c| constant_time_eq_str(&c.token_hash, &hash))
            {
                dev.last_seen_ms = Some(now);
                dev.last_ip = Some(remote_ip);
                if !clean_name.is_empty() {
                    dev.name = clean_name.clone();
                }
                let client_id = dev.id.clone();
                let _ = self.persist_locked(&inner).await;
                return Ok((
                    client_id.clone(),
                    clean_name,
                    clean_system,
                    ServerMessage::HelloOk {
                        version: PROTOCOL_VERSION,
                        host_id,
                        host_name,
                        app_version: env!("CARGO_PKG_VERSION").to_owned(),
                        fingerprint,
                        client_id,
                        issued_token: None,
                    },
                ));
            }
            return Err((
                "unauthorized".into(),
                "设备令牌已失效或已被宿主机移除，请重新配对。".into(),
            ));
        }

        // Path 2: First-time pairing with one-time pairing code
        let Some(raw_code) = pair_code.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(("unauthorized".into(), "缺少配对码或设备令牌。".into()));
        };
        if inner
            .active_pair
            .as_ref()
            .is_some_and(|p| now >= p.expires_at_ms)
        {
            inner.active_pair = None;
        }
        let Some(active) = inner.active_pair.as_mut() else {
            return Err((
                "not_pairing".into(),
                "宿主机当前未开启配对码，请在家里 AntiCode 中点击「生成配对码」。".into(),
            ));
        };
        let provided_norm = normalize_pairing_code(raw_code);
        if !constant_time_eq_str(&active.code_norm, &provided_norm) {
            active.attempts += 1;
            if active.attempts >= MAX_PAIR_ATTEMPTS {
                inner.active_pair = None;
                return Err((
                    "code_locked".into(),
                    "配对码错误次数过多，已自动失效，请重新生成。".into(),
                ));
            }
            return Err(("bad_code".into(), "配对码不正确。".into()));
        }

        // Code matched: consume it and issue a dedicated device token
        inner.active_pair = None;
        let issued_token = random_token_b64()
            .map_err(|e| ("internal".into(), format!("生成设备令牌失败：{e}")))?;
        let token_hash = sha256_hex(issued_token.as_bytes());
        let client_id = Uuid::new_v4().to_string();
        inner.persisted.trusted_clients.push(TrustedClientDevice {
            id: client_id.clone(),
            name: clean_name.clone(),
            system: clean_system.clone(),
            token_hash,
            paired_at_ms: now,
            last_seen_ms: Some(now),
            last_ip: Some(remote_ip),
        });
        let _ = self.persist_locked(&inner).await;

        Ok((
            client_id.clone(),
            clean_name,
            clean_system,
            ServerMessage::HelloOk {
                version: PROTOCOL_VERSION,
                host_id,
                host_name,
                app_version: env!("CARGO_PKG_VERSION").to_owned(),
                fingerprint,
                client_id,
                issued_token: Some(issued_token),
            },
        ))
    }

    // -----------------------------------------------------------------------
    // Company Client Mode: connect, proxy invoke + streams, disconnect
    // -----------------------------------------------------------------------

    pub async fn connect_remote(
        self: &Arc<Self>,
        input: RemoteConnectInput,
    ) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        self.disconnect_remote().await;

        let (address, pair_code, existing_token, expected_fp, existing_profile_id) =
            if let Some(pid) = input
                .profile_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let inner = self.inner.lock().await;
                let profile = inner
                    .persisted
                    .saved_profiles
                    .iter()
                    .find(|p| p.id == pid)
                    .cloned()
                    .context("未找到已保存的远程主机配置。")?;
                (
                    profile.address,
                    None,
                    Some(profile.token),
                    Some(profile.fingerprint),
                    Some(profile.id),
                )
            } else if let Some(uri) = input
                .invite_uri
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let invite = ConnectionInvite::parse_uri(uri)?;
                (
                    invite.addr,
                    Some(invite.code),
                    None,
                    (!invite.fp.is_empty()).then_some(invite.fp),
                    None,
                )
            } else {
                let addr = input
                    .address
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .context("请输入家里 AntiCode 的 IP:端口 地址。")?
                    .to_owned();
                let code = input
                    .pair_code
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let fp = input
                    .fingerprint
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                (addr, code, None, fp, None)
            };

        let normalized_addr = normalize_remote_addr(&address)?;
        let (connector, observed_fp) = build_pinned_tls_connector(expected_fp.as_deref())?;

        let tcp = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(&normalized_addr))
            .await
            .context("连接家里 AntiCode 超时，请检查 IP、端口转发或防火墙。")?
            .with_context(|| format!("无法连接到 {normalized_addr}"))?;

        let server_name = rustls::pki_types::ServerName::try_from("anticode.local")
            .context("Invalid TLS SNI")?;
        let tls_stream = tokio::time::timeout(
            Duration::from_secs(10),
            connector.connect(server_name, tcp),
        )
        .await
        .context("TLS 加密握手超时。")?
        .context("TLS 加密握手或证书指纹校验失败")?;

        let ws_url = format!("wss://{normalized_addr}/ws");
        let (ws, _) = tokio::time::timeout(
            Duration::from_secs(10),
            tokio_tungstenite::client_async(ws_url, tls_stream),
        )
        .await
        .context("WebSocket 握手超时。")?
        .context("WebSocket 握手失败")?;

        let (mut ws_sink, mut ws_stream) = ws.split();
        let client_name = input
            .client_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(default_host_device_name);

        let hello = ClientMessage::Hello {
            version: PROTOCOL_VERSION,
            client_name,
            system: desktop_system_label(),
            pair_code,
            token: existing_token.clone(),
        };
        ws_sink
            .send(WsMessage::Text(serde_json::to_string(&hello)?.into()))
            .await?;

        let reply = tokio::time::timeout(Duration::from_secs(10), ws_stream.next())
            .await
            .context("等待宿主机认证响应超时。")?
            .context("连接已关闭。")?
            .context("读取认证响应失败。")?;

        let WsMessage::Text(reply_text) = reply else {
            bail!("宿主机返回了无效的握手帧。");
        };
        let (host_id, host_name, app_version, server_fp, client_id, issued_token) =
            match serde_json::from_str::<ServerMessage>(&reply_text)? {
                ServerMessage::HelloOk {
                    host_id,
                    host_name,
                    app_version,
                    fingerprint,
                    client_id,
                    issued_token,
                    ..
                } => (
                    host_id,
                    host_name,
                    app_version,
                    fingerprint,
                    client_id,
                    issued_token,
                ),
                ServerMessage::HelloErr { message, .. } => bail!("{message}"),
                _ => bail!("宿主机返回了意外的握手消息。"),
            };

        let pinned_fp = observed_fp
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or(server_fp);
        let final_token = issued_token
            .or(existing_token)
            .context("宿主机未签发设备令牌。")?;
        let now = now_epoch_ms();
        let profile_id = existing_profile_id.unwrap_or_else(|| Uuid::new_v4().to_string());

        {
            let mut inner = self.inner.lock().await;
            inner.persisted.saved_profiles.retain(|p| {
                p.id != profile_id && !(p.host_id == host_id && p.address == normalized_addr)
            });
            inner.persisted.saved_profiles.insert(
                0,
                SavedRemoteProfile {
                    id: profile_id.clone(),
                    host_id: host_id.clone(),
                    name: host_name.clone(),
                    address: normalized_addr.clone(),
                    fingerprint: pinned_fp.clone(),
                    client_id,
                    token: final_token,
                    last_connected_ms: now,
                },
            );
            inner.persisted.last_target = Some(profile_id.clone());
            self.persist_locked(&inner).await?;
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<ClientMessage>();
        let (binary_tx, mut binary_rx) = mpsc::channel::<BinaryPacket>(MAX_BINARY_QUEUE);
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let streams: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let media_streams: Arc<Mutex<HashMap<u32, Arc<LatestRawFrameSlot>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let pending_media_frames: Arc<Mutex<HashMap<u32, PendingEarlyMediaFrame>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let tcp_conns: Arc<Mutex<HashMap<u32, ClientTcpConnState>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let tcp_forwards: Arc<Mutex<HashMap<u16, RunningClientTcpForward>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (close_tx, mut close_rx) = watch::channel(false);

        let view = RemoteClientSessionView {
            connected: true,
            profile_id,
            host_id,
            host_name,
            address: normalized_addr,
            fingerprint: pinned_fp,
            app_version,
            connected_at_ms: now,
        };
        let active = Arc::new(ActiveRemoteClient {
            view,
            tx: tx.clone(),
            binary_tx: binary_tx.clone(),
            pending: Arc::clone(&pending),
            streams: Arc::clone(&streams),
            media_streams: Arc::clone(&media_streams),
            pending_media_frames: Arc::clone(&pending_media_frames),
            tcp_conns: Arc::clone(&tcp_conns),
            tcp_forwards: Arc::clone(&tcp_forwards),
            next_id: AtomicU64::new(1),
            next_conn_id: AtomicU32::new(1),
            close_tx,
        });
        self.inner.lock().await.active_client = Some(Arc::clone(&active));

        // Writer + heartbeat loop (control frames prioritized over binary)
        let tx_hb = tx.clone();
        let mut close_rx_w = close_rx.clone();
        let writer = tokio::spawn(async move {
            let mut ping_tick = tokio::time::interval(Duration::from_secs(15));
            loop {
                tokio::select! {
                    biased;
                    _ = close_rx_w.changed() => {
                        if *close_rx_w.borrow() {
                            let _ = ws_sink.send(WsMessage::Close(None)).await;
                            break;
                        }
                    }
                    _ = ping_tick.tick() => {
                        let _ = tx_hb.send(ClientMessage::Ping { ts: now_epoch_ms() });
                    }
                    maybe_msg = rx.recv() => {
                        let Some(msg) = maybe_msg else { break };
                        let Ok(text) = serde_json::to_string(&msg) else { continue };
                        if ws_sink.send(WsMessage::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    maybe_bin = binary_rx.recv() => {
                        let Some(pkt) = maybe_bin else { break };
                        if ws_sink.send(WsMessage::Binary(pkt.encode().into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        // Reader loop
        let mgr_r = Arc::clone(self);
        let active_ptr = Arc::clone(&active);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = close_rx.changed() => {
                        if *close_rx.borrow() { break; }
                    }
                    next = ws_stream.next() => {
                        let Some(Ok(frame)) = next else { break };
                        match frame {
                            WsMessage::Text(txt) => {
                                let Ok(msg) = serde_json::from_str::<ServerMessage>(&txt) else {
                                    continue;
                                };
                                match msg {
                                    ServerMessage::Result { id, ok, data, error } => {
                                        if let Some(waiter) = pending.lock().await.remove(&id) {
                                            if ok {
                                                let _ = waiter.send(Ok(data.unwrap_or(Value::Null)));
                                            } else {
                                                let _ = waiter.send(Err(anyhow::anyhow!(
                                                    "{}",
                                                    error.unwrap_or_else(|| "远程调用失败".into())
                                                )));
                                            }
                                        }
                                    }
                                    ServerMessage::StreamChunk { stream_id, payload } => {
                                        if let Some(stx) = streams.lock().await.get(&stream_id) {
                                            let _ = stx.send(payload);
                                        }
                                    }
                                    ServerMessage::StreamEnd { stream_id, .. } => {
                                        streams.lock().await.remove(&stream_id);
                                    }
                                    ServerMessage::Event { event, payload } => {
                                        if let Some(cb) = mgr_r.on_remote_event.read().await.clone() {
                                            cb(event, payload);
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            WsMessage::Binary(bytes) => {
                                let raw = bytes.as_ref();
                                if raw.len() < BINARY_HEADER_BYTES {
                                    continue;
                                }
                                match BinaryChannelKind::from_u8(raw[0]) {
                                    Some(BinaryChannelKind::MediaFrame) => {
                                        // Zero-decode passthrough into drop-oldest LatestRawFrameSlot.
                                        // Lock order: `media_streams` -> `pending_media_frames` to prevent
                                        // TOCTOU drops when the initial frame arrives before registration.
                                        let stream_id = u32::from_be_bytes([raw[1], raw[2], raw[3], raw[4]]);
                                        let streams_guard = media_streams.lock().await;
                                        if let Some(slot) = streams_guard.get(&stream_id) {
                                            slot.push(raw.to_vec());
                                        } else {
                                            let now = now_epoch_ms();
                                            let mut early = pending_media_frames.lock().await;
                                            early.retain(|_, v| {
                                                now.saturating_sub(v.received_at_ms)
                                                    <= PENDING_MEDIA_FRAME_TTL_MS
                                            });
                                            if !early.contains_key(&stream_id)
                                                && early.len() >= MAX_PENDING_MEDIA_STREAMS
                                                && let Some(oldest_id) = early
                                                    .iter()
                                                    .min_by_key(|(_, v)| v.received_at_ms)
                                                    .map(|(&k, _)| k)
                                            {
                                                early.remove(&oldest_id);
                                            }
                                            early.insert(
                                                stream_id,
                                                PendingEarlyMediaFrame {
                                                    raw: raw.to_vec(),
                                                    received_at_ms: now,
                                                },
                                            );
                                        }
                                    }
                                    Some(BinaryChannelKind::BinaryBlob) => {
                                        let Ok(pkt) = BinaryPacket::decode(raw) else {
                                            continue;
                                        };
                                        let Ok(tunnel_frame) = TcpTunnelFrame::decode(&pkt.payload) else {
                                            continue;
                                        };
                                        let conn_id = pkt.stream_id;
                                        match tunnel_frame {
                                            TcpTunnelFrame::OpenOk => {
                                                let mut guard = tcp_conns.lock().await;
                                                if let Some(conn) = guard.get_mut(&conn_id)
                                                    && let Some(waiter) = conn.open_tx.take()
                                                {
                                                    let _ = waiter.send(Ok(()));
                                                }
                                            }
                                            TcpTunnelFrame::Data(chunk) => {
                                                let data_tx = tcp_conns
                                                    .lock()
                                                    .await
                                                    .get(&conn_id)
                                                    .map(|c| c.data_tx.clone());
                                                if let Some(dtx) = data_tx
                                                    && dtx.send(chunk).await.is_err()
                                                {
                                                    tcp_conns.lock().await.remove(&conn_id);
                                                }
                                            }
                                            TcpTunnelFrame::Close { reason } => {
                                                if let Some(mut conn) = tcp_conns.lock().await.remove(&conn_id)
                                                    && let Some(waiter) = conn.open_tx.take()
                                                {
                                                    let msg = if reason.is_empty() {
                                                        "远程端口转发连接已关闭。".to_owned()
                                                    } else {
                                                        reason
                                                    };
                                                    let _ = waiter.send(Err(anyhow::anyhow!("{msg}")));
                                                }
                                            }
                                            TcpTunnelFrame::Open { .. } => {}
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            WsMessage::Close(_) => break,
                            _ => {}
                        }
                    }
                }
            }
            writer.abort();
            for (_, waiter) in pending.lock().await.drain() {
                let _ = waiter.send(Err(anyhow::anyhow!("与远程 AntiCode 的连接已断开。")));
            }
            streams.lock().await.clear();
            for (_, slot) in media_streams.lock().await.drain() {
                slot.close();
            }
            pending_media_frames.lock().await.clear();
            for (_, fwd) in tcp_forwards.lock().await.drain() {
                let _ = fwd.stop_tx.send(true);
            }
            for (_, mut conn) in tcp_conns.lock().await.drain() {
                if let Some(waiter) = conn.open_tx.take() {
                    let _ = waiter.send(Err(anyhow::anyhow!("与远程 AntiCode 的连接已断开。")));
                }
            }
            let mut inner = mgr_r.inner.lock().await;
            if inner
                .active_client
                .as_ref()
                .is_some_and(|cur| Arc::ptr_eq(cur, &active_ptr))
            {
                inner.active_client = None;
            }
            drop(inner);
            mgr_r.notify_ui().await;
        });

        self.notify_ui().await;
        self.status().await
    }

    pub async fn disconnect_remote(&self) {
        let prev = self.inner.lock().await.active_client.take();
        if let Some(client) = prev {
            let _ = client.close_tx.send(true);
            for (_, waiter) in client.pending.lock().await.drain() {
                let _ = waiter.send(Err(anyhow::anyhow!("已断开远程 AntiCode 连接。")));
            }
            client.streams.lock().await.clear();
            for (_, slot) in client.media_streams.lock().await.drain() {
                slot.close();
            }
            client.pending_media_frames.lock().await.clear();
            for (_, fwd) in client.tcp_forwards.lock().await.drain() {
                let _ = fwd.stop_tx.send(true);
            }
            for (_, mut conn) in client.tcp_conns.lock().await.drain() {
                if let Some(waiter) = conn.open_tx.take() {
                    let _ = waiter.send(Err(anyhow::anyhow!("已断开远程 AntiCode 连接。")));
                }
            }
        }
        self.notify_ui().await;
    }

    pub async fn update_startup_preferences(
        self: &Arc<Self>,
        startup_mode: Option<RemoteStartupMode>,
        last_target: Option<String>,
    ) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        {
            let mut inner = self.inner.lock().await;
            if let Some(mode) = startup_mode {
                inner.persisted.startup_mode = mode;
            }
            if let Some(target_raw) = last_target {
                let trimmed = target_raw.trim();
                if trimmed.is_empty() {
                    inner.persisted.last_target = None;
                } else if trimmed.eq_ignore_ascii_case("local") {
                    inner.persisted.last_target = Some("local".to_owned());
                } else if inner
                    .persisted
                    .saved_profiles
                    .iter()
                    .any(|p| p.id == trimmed)
                {
                    inner.persisted.last_target = Some(trimmed.to_owned());
                }
            }
            self.persist_locked(&inner).await?;
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn remove_saved_profile(
        self: &Arc<Self>,
        profile_id: &str,
    ) -> Result<RemoteWorkspaceStatus> {
        self.ensure_loaded().await?;
        let should_disconnect = {
            let mut inner = self.inner.lock().await;
            inner.persisted.saved_profiles.retain(|p| p.id != profile_id);
            if inner.persisted.last_target.as_deref() == Some(profile_id) {
                inner.persisted.last_target = None;
            }
            self.persist_locked(&inner).await?;
            inner
                .active_client
                .as_ref()
                .is_some_and(|c| c.view.profile_id == profile_id)
        };
        if should_disconnect {
            self.disconnect_remote().await;
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn invoke_remote(
        &self,
        command: String,
        args: Value,
        stream_tx: Option<mpsc::UnboundedSender<Value>>,
    ) -> Result<Value> {
        let client = self
            .inner
            .lock()
            .await
            .active_client
            .clone()
            .context("当前未连接到远程 AntiCode。")?;

        let id = client.next_id.fetch_add(1, Ordering::SeqCst);
        let stream_id = stream_tx.map(|stx| {
            let sid = format!("s-{id}-{}", Uuid::new_v4());
            (sid, stx)
        });
        let sid_clone = if let Some((sid, stx)) = stream_id {
            client.streams.lock().await.insert(sid.clone(), stx);
            Some(sid)
        } else {
            None
        };

        let (res_tx, res_rx) = oneshot::channel();
        client.pending.lock().await.insert(id, res_tx);
        if client
            .tx
            .send(ClientMessage::Invoke {
                id,
                command,
                args,
                stream_id: sid_clone.clone(),
            })
            .is_err()
        {
            client.pending.lock().await.remove(&id);
            if let Some(sid) = sid_clone {
                client.streams.lock().await.remove(&sid);
            }
            bail!("发送远程请求失败，连接已关闭。");
        }

        let result = res_rx
            .await
            .context("等待远程响应中断，连接已关闭。")?;
        if let Some(sid) = sid_clone
            && result.is_err()
        {
            client.streams.lock().await.remove(&sid);
        }
        result
    }

    /// Registers a client-side drop-oldest `LatestRawFrameSlot` for incoming WSS `MediaFrame`
    /// packets matching `stream_id`. Used by `remote_workspace_proxy_binary_stream`.
    pub async fn register_remote_media_stream(
        &self,
        stream_id: u32,
    ) -> Result<Arc<LatestRawFrameSlot>> {
        let client = self
            .inner
            .lock()
            .await
            .active_client
            .clone()
            .context("当前未连接到远程 AntiCode。")?;
        let slot = Arc::new(LatestRawFrameSlot::new());
        // Lock order: `media_streams` -> `pending_media_frames` matches the reader loop so
        // an early initial frame can never slip between lookup and registration.
        let mut streams_guard = client.media_streams.lock().await;
        {
            let now = now_epoch_ms();
            let mut early = client.pending_media_frames.lock().await;
            early.retain(|_, v| now.saturating_sub(v.received_at_ms) <= PENDING_MEDIA_FRAME_TTL_MS);
            if let Some(pending) = early.remove(&stream_id) {
                slot.push(pending.raw);
            }
        }
        if let Some(prev) = streams_guard.insert(stream_id, Arc::clone(&slot)) {
            prev.close();
        }
        Ok(slot)
    }

    pub async fn unregister_remote_media_stream(&self, stream_id: u32) {
        let client = self.inner.lock().await.active_client.clone();
        if let Some(client) = client {
            let mut streams_guard = client.media_streams.lock().await;
            client.pending_media_frames.lock().await.remove(&stream_id);
            if let Some(prev) = streams_guard.remove(&stream_id) {
                prev.close();
            }
        }
    }

    /// Sends a pre-encoded `BinaryPacket` (typically `BinaryChannelKind::MediaInput`)
    /// from the company client to the remote home host over WSS binary frames.
    pub async fn send_remote_binary_raw(&self, raw_packet: Vec<u8>) -> Result<()> {
        let pkt = BinaryPacket::decode(&raw_packet)?;
        if pkt.kind != BinaryChannelKind::MediaInput {
            bail!(
                "send_remote_binary_raw only accepts MediaInput packets (got {:?})",
                pkt.kind
            );
        }
        let client = self
            .inner
            .lock()
            .await
            .active_client
            .clone()
            .context("当前未连接到远程 AntiCode。")?;
        client
            .binary_tx
            .try_send(pkt)
            .map_err(|err| anyhow::anyhow!("发送远程二进制输入失败：{err}"))
    }

    /// Phase 4: Opens a local `127.0.0.1:0` listener on the company client that tunnels
    /// TCP connections over `BinaryChannelKind::BinaryBlob` to `127.0.0.1:<remote_port>`
    /// on the remote home host (allowing the company's system browser to open home `localhost`).
    pub async fn open_tcp_forward(&self, remote_port: u16) -> Result<RemoteTcpForwardView> {
        if remote_port == 0 {
            bail!("远程目标端口无效（不能为 0）。");
        }
        let client = self
            .inner
            .lock()
            .await
            .active_client
            .clone()
            .context("当前未连接到远程 AntiCode。")?;

        {
            let guard = client.tcp_forwards.lock().await;
            if let Some(existing) = guard.get(&remote_port) {
                return Ok(existing.view.clone());
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .context("无法在本地绑定端口转发监听端口。")?;
        let local_port = listener.local_addr()?.port();
        let view = RemoteTcpForwardView {
            remote_port,
            local_port,
            local_url: format!("http://127.0.0.1:{local_port}"),
        };
        let (stop_tx, mut stop_rx) = watch::channel(false);

        {
            let mut guard = client.tcp_forwards.lock().await;
            if let Some(existing) = guard.get(&remote_port) {
                return Ok(existing.view.clone());
            }
            guard.insert(
                remote_port,
                RunningClientTcpForward {
                    view: view.clone(),
                    stop_tx,
                },
            );
        }

        let client_ref = Arc::clone(&client);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((local_stream, _)) = accepted else { break };
                        let _ = local_stream.set_nodelay(true);
                        let cli = Arc::clone(&client_ref);
                        tokio::spawn(async move {
                            let mut conn_id = cli.next_conn_id.fetch_add(1, Ordering::Relaxed);
                            if conn_id == 0 {
                                conn_id = cli.next_conn_id.fetch_add(1, Ordering::Relaxed);
                            }
                            let (open_tx, open_rx) = oneshot::channel::<Result<()>>();
                            let (data_tx, mut data_rx) = mpsc::channel::<Vec<u8>>(32);
                            cli.tcp_conns.lock().await.insert(
                                conn_id,
                                ClientTcpConnState {
                                    open_tx: Some(open_tx),
                                    data_tx,
                                },
                            );

                            let open_pkt = TcpTunnelFrame::Open { target_port: remote_port }
                                .to_binary_packet(conn_id, 0);
                            if cli.binary_tx.send(open_pkt).await.is_err() {
                                cli.tcp_conns.lock().await.remove(&conn_id);
                                return;
                            }

                            match tokio::time::timeout(Duration::from_secs(5), open_rx).await {
                                Ok(Ok(Ok(()))) => {}
                                _ => {
                                    cli.tcp_conns.lock().await.remove(&conn_id);
                                    return;
                                }
                            }

                            let (mut rd, mut wr) = local_stream.into_split();
                            let write_task = tokio::spawn(async move {
                                while let Some(chunk) = data_rx.recv().await {
                                    if wr.write_all(&chunk).await.is_err() {
                                        break;
                                    }
                                }
                                let _ = wr.shutdown().await;
                            });

                            let mut buf = vec![0u8; MAX_TCP_TUNNEL_CHUNK_BYTES];
                            let mut seq: u32 = 1;
                            loop {
                                match rd.read(&mut buf).await {
                                    Ok(0) => break,
                                    Ok(n) => {
                                        let pkt = TcpTunnelFrame::Data(buf[..n].to_vec())
                                            .to_binary_packet(conn_id, seq);
                                        seq = seq.wrapping_add(1).max(1);
                                        if cli.binary_tx.send(pkt).await.is_err() {
                                            break;
                                        }
                                    }
                                    Err(_) => break,
                                }
                            }

                            cli.tcp_conns.lock().await.remove(&conn_id);
                            write_task.abort();
                            let _ = cli
                                .binary_tx
                                .send(
                                    TcpTunnelFrame::Close {
                                        reason: String::new(),
                                    }
                                    .to_binary_packet(conn_id, seq),
                                )
                                .await;
                        });
                    }
                }
            }
        });

        Ok(view)
    }

    pub async fn stop_tcp_forward(&self, remote_port: u16) -> Result<()> {
        let client = self
            .inner
            .lock()
            .await
            .active_client
            .clone()
            .context("当前未连接到远程 AntiCode。")?;
        if let Some(fwd) = client.tcp_forwards.lock().await.remove(&remote_port) {
            let _ = fwd.stop_tx.send(true);
        }
        Ok(())
    }

    pub async fn list_tcp_forwards(&self) -> Vec<RemoteTcpForwardView> {
        let Some(client) = self.inner.lock().await.active_client.clone() else {
            return Vec::new();
        };
        client
            .tcp_forwards
            .lock()
            .await
            .values()
            .map(|f| f.view.clone())
            .collect()
    }
}

async fn push_to_client_media_slot(
    slots: &ClientMediaSlotMap,
    media_tx: &mpsc::Sender<BinaryPacket>,
    pkt: BinaryPacket,
) {
    let stream_id = pkt.stream_id;
    let slot = {
        let mut guard = slots.lock().await;
        if let Some(existing) = guard.get(&stream_id) {
            Arc::clone(existing)
        } else {
            let fresh = Arc::new(LatestFrameSlot::new());
            guard.insert(stream_id, Arc::clone(&fresh));
            let pump_slot = Arc::clone(&fresh);
            let pump_tx = media_tx.clone();
            let slots_ref = Arc::clone(slots);
            tokio::spawn(async move {
                while let Some(frame) = pump_slot.take_next().await {
                    if pump_tx.send(frame).await.is_err() {
                        break;
                    }
                }
                slots_ref.lock().await.remove(&stream_id);
            });
            fresh
        }
    };
    slot.push(pkt);
}

async fn send_ws_server<S>(sink: &mut S, msg: &ServerMessage) -> Result<()>
where
    S: futures_util::Sink<WsMessage, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    let text = serde_json::to_string(msg)?;
    sink.send(WsMessage::Text(text.into())).await?;
    Ok(())
}

pub fn normalize_remote_addr(raw: &str) -> Result<String> {
    let trimmed = raw
        .trim()
        .trim_start_matches("wss://")
        .trim_start_matches("https://")
        .trim_start_matches("ws://")
        .trim_start_matches("http://")
        .trim_end_matches('/');
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        bail!("请输入有效的 IP:端口 或 域名:端口 地址。");
    }
    if trimmed.contains(':') {
        Ok(trimmed.to_owned())
    } else {
        Ok(format!("{trimmed}:{}", protocol::DEFAULT_REMOTE_PORT))
    }
}

fn discover_local_tcp_addrs(port: u16) -> Vec<String> {
    let mut addrs = Vec::new();
    // Standard UDP connect trick finds the primary outbound LAN IP without sending packets
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0")
        && sock.connect("8.8.8.8:80").is_ok()
        && let Ok(local) = sock.local_addr()
        && !local.ip().is_loopback()
        && !local.ip().is_unspecified()
    {
        addrs.push(format!("{}:{port}", local.ip()));
    }
    if addrs.is_empty() {
        addrs.push(format!("127.0.0.1:{port}"));
    }
    addrs
}

fn preferred_invite_addr(cfg: &RemoteHostConfig, local_addrs: &[String], port: u16) -> String {
    if !cfg.public_address.trim().is_empty() {
        return normalize_remote_addr(&cfg.public_address)
            .unwrap_or_else(|_| cfg.public_address.trim().to_owned());
    }
    local_addrs
        .first()
        .cloned()
        .unwrap_or_else(|| format!("127.0.0.1:{port}"))
}

pub fn is_valid_fingerprint_pair(expected: &str, actual: &str) -> bool {
    let e = normalize_fingerprint(expected);
    let a = normalize_fingerprint(actual);
    e.len() == 64 && constant_time_eq_str(&e, &a)
}

#[allow(dead_code)]
fn _is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct EchoDispatcher;
    impl RemoteCommandDispatcher for EchoDispatcher {
        fn dispatch(
            &self,
            command: String,
            args: Value,
            stream_tx: Option<mpsc::UnboundedSender<Value>>,
        ) -> BoxFuture<'_, Result<Value>> {
            Box::pin(async move {
                if let Some(tx) = stream_tx {
                    let _ = tx.send(json!({ "chunk": 1 }));
                    let _ = tx.send(json!({ "chunk": 2 }));
                }
                Ok(json!({ "echoCommand": command, "args": args }))
            })
        }
    }

    #[tokio::test]
    async fn end_to_end_tls_wss_pairing_pinning_stream_and_revoke() {
        let host_dir =
            std::env::temp_dir().join(format!("anticode-rw-host-{}", Uuid::new_v4()));
        let client_dir =
            std::env::temp_dir().join(format!("anticode-rw-client-{}", Uuid::new_v4()));

        let host_mgr = RemoteWorkspaceManager::new(host_dir.clone());
        let client_mgr = RemoteWorkspaceManager::new(client_dir.clone());
        host_mgr
            .attach(Arc::new(EchoDispatcher), None, None)
            .await;
        client_mgr
            .attach(Arc::new(EchoDispatcher), None, None)
            .await;

        let host_st = host_mgr
            .update_host_config(RemoteHostConfig {
                enabled: true,
                port: 47_381,
                bind_host: "127.0.0.1".into(),
                public_address: "127.0.0.1:47381".into(),
                host_name: "家里 Mac Studio".into(),
                allow_snapshot_handoff: true,
            })
            .await
            .unwrap();
        assert_eq!(host_st.host_status, "listening");

        let invite_st = host_mgr.create_pairing_invite().await.unwrap();
        let invite = invite_st.active_invite.expect("active invite");

        // 1. Tampered fingerprint must be rejected at TLS handshake
        let bad_fp = "0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000 0000";
        let err = client_mgr
            .connect_remote(RemoteConnectInput {
                profile_id: None,
                invite_uri: None,
                address: Some("127.0.0.1:47381".into()),
                pair_code: Some(invite.code.clone()),
                fingerprint: Some(bad_fp.into()),
                client_name: Some("公司 MacBook".into()),
            })
            .await;
        assert!(err.is_err());

        // 2. Connect cleanly using invite URI (pinned fingerprint + pairing code)
        let connected = client_mgr
            .connect_remote(RemoteConnectInput {
                profile_id: None,
                invite_uri: Some(invite.uri.clone()),
                address: None,
                pair_code: None,
                fingerprint: None,
                client_name: Some("公司 MacBook".into()),
            })
            .await
            .unwrap();
        let session_view = connected.client_session.expect("connected session");
        assert_eq!(session_view.host_name, "家里 Mac Studio");
        let saved_profile_id = session_view.profile_id.clone();
        assert_eq!(connected.last_target.as_deref(), Some(saved_profile_id.as_str()));

        // 3. Unary + streaming remote invoke
        let (stx, mut srx) = mpsc::unbounded_channel();
        let reply = client_mgr
            .invoke_remote("sidebar".into(), json!({ "ok": true }), Some(stx))
            .await
            .unwrap();
        assert_eq!(reply["echoCommand"], "sidebar");
        assert_eq!(srx.recv().await.unwrap()["chunk"], 1);
        assert_eq!(srx.recv().await.unwrap()["chunk"], 2);

        // 4. Disconnect and reconnect with saved profile (token auth, no pairing code)
        client_mgr.disconnect_remote().await;
        let reconnected = client_mgr
            .connect_remote(RemoteConnectInput {
                profile_id: Some(saved_profile_id.clone()),
                invite_uri: None,
                address: None,
                pair_code: None,
                fingerprint: None,
                client_name: None,
            })
            .await
            .unwrap();
        assert!(reconnected.client_session.is_some());

        // 5. Revoke trusted client from host side -> subsequent reconnect fails
        let host_after = host_mgr.status().await.unwrap();
        let cid = host_after.trusted_clients[0].id.clone();
        host_mgr.revoke_client(&cid).await.unwrap();
        client_mgr.disconnect_remote().await;
        let denied = client_mgr
            .connect_remote(RemoteConnectInput {
                profile_id: Some(saved_profile_id),
                invite_uri: None,
                address: None,
                pair_code: None,
                fingerprint: None,
                client_name: None,
            })
            .await;
        assert!(denied.is_err());

        host_mgr.stop_host_server().await;
        let _ = std::fs::remove_dir_all(host_dir);
        let _ = std::fs::remove_dir_all(client_dir);
    }

    #[tokio::test]
    async fn startup_preferences_persist_and_clear_on_profile_removal() {
        let dir = std::env::temp_dir().join(format!("rw-startup-prefs-{}", Uuid::new_v4()));
        let mgr = RemoteWorkspaceManager::new(dir.clone());
        let initial = mgr.status().await.unwrap();
        assert_eq!(initial.startup_mode, RemoteStartupMode::Ask);
        assert_eq!(initial.last_target, None);

        {
            let mut inner = mgr.inner.lock().await;
            inner.persisted.saved_profiles.push(SavedRemoteProfile {
                id: "prof-home".into(),
                host_id: "host-home".into(),
                name: "家里 Mac".into(),
                address: "10.0.0.8:47600".into(),
                fingerprint: "aa:bb".into(),
                client_id: "cli-1".into(),
                token: "tok-1".into(),
                last_connected_ms: 1000,
            });
            mgr.persist_locked(&inner).await.unwrap();
        }

        let updated = mgr
            .update_startup_preferences(Some(RemoteStartupMode::Last), Some("prof-home".into()))
            .await
            .unwrap();
        assert_eq!(updated.startup_mode, RemoteStartupMode::Last);
        assert_eq!(updated.last_target.as_deref(), Some("prof-home"));

        // Reload from disk with a fresh manager instance
        let reloaded_mgr = RemoteWorkspaceManager::new(dir.clone());
        let reloaded = reloaded_mgr.status().await.unwrap();
        assert_eq!(reloaded.startup_mode, RemoteStartupMode::Last);
        assert_eq!(reloaded.last_target.as_deref(), Some("prof-home"));

        // Unknown profile target is ignored while mode updates cleanly
        let ignored = reloaded_mgr
            .update_startup_preferences(Some(RemoteStartupMode::Local), Some("non-existent".into()))
            .await
            .unwrap();
        assert_eq!(ignored.startup_mode, RemoteStartupMode::Local);
        assert_eq!(ignored.last_target.as_deref(), Some("prof-home"));

        // Removing the referenced profile clears last_target
        let after_rm = reloaded_mgr.remove_saved_profile("prof-home").await.unwrap();
        assert_eq!(after_rm.last_target, None);

        // Explicitly recording "local" works even without profiles
        let local_target = reloaded_mgr
            .update_startup_preferences(None, Some("LOCAL".into()))
            .await
            .unwrap();
        assert_eq!(local_target.last_target.as_deref(), Some("local"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn binary_media_frames_media_input_and_phase4_tcp_port_forwarding_over_wss() {
        let host_dir =
            std::env::temp_dir().join(format!("anticode-rw-bin-host-{}", Uuid::new_v4()));
        let client_dir =
            std::env::temp_dir().join(format!("anticode-rw-bin-client-{}", Uuid::new_v4()));

        let host_mgr = RemoteWorkspaceManager::new(host_dir.clone());
        let client_mgr = RemoteWorkspaceManager::new(client_dir.clone());
        host_mgr
            .attach(Arc::new(EchoDispatcher), None, None)
            .await;
        client_mgr
            .attach(Arc::new(EchoDispatcher), None, None)
            .await;

        let (input_tx, mut input_rx) = mpsc::unbounded_channel::<BinaryPacket>();
        struct CaptureInputHandler {
            tx: mpsc::UnboundedSender<BinaryPacket>,
        }
        impl RemoteBinaryHandler for CaptureInputHandler {
            fn on_media_input(&self, _client_id: String, packet: BinaryPacket) -> BoxFuture<'_, ()> {
                let tx = self.tx.clone();
                Box::pin(async move {
                    let _ = tx.send(packet);
                })
            }
        }
        host_mgr
            .set_binary_handler(Some(Arc::new(CaptureInputHandler { tx: input_tx })))
            .await;

        // Start a dummy loopback service on the host side to verify Phase 4 TCP forwarding
        let dummy_srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dummy_port = dummy_srv.local_addr().unwrap().port();
        let blocked_srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let blocked_port = blocked_srv.local_addr().unwrap().port();
        host_mgr
            .set_blocked_port_checker(Some(Arc::new(move |p| p == blocked_port)))
            .await;

        let srv_task = tokio::spawn(async move {
            if let Ok((mut sock, _)) = dummy_srv.accept().await {
                let mut req = [0u8; 64];
                if let Ok(n) = sock.read(&mut req).await {
                    let _ = sock.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await;
                    let _ = sock.write_all(&req[..n]).await;
                }
            }
        });

        // Pick a free ephemeral port for the host WSS server
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let host_port = probe.local_addr().unwrap().port();
        drop(probe);

        host_mgr
            .update_host_config(RemoteHostConfig {
                enabled: true,
                port: host_port,
                bind_host: "127.0.0.1".into(),
                public_address: format!("127.0.0.1:{host_port}"),
                host_name: "家里主机".into(),
                allow_snapshot_handoff: true,
            })
            .await
            .unwrap();
        let invite = host_mgr
            .create_pairing_invite()
            .await
            .unwrap()
            .active_invite
            .unwrap();
        client_mgr
            .connect_remote(RemoteConnectInput {
                profile_id: None,
                invite_uri: Some(invite.uri),
                address: None,
                pair_code: None,
                fingerprint: None,
                client_name: Some("公司电脑".into()),
            })
            .await
            .unwrap();

        // 1. Register client media stream & verify zero-decode MediaFrame delivery + active count
        let media_slot = client_mgr.register_remote_media_stream(77).await.unwrap();
        let media_pkt = BinaryPacket {
            kind: BinaryChannelKind::MediaFrame,
            stream_id: 77,
            seq: 5,
            payload: vec![0x11, 0x01, 0x00, 0xc8],
        };
        assert_eq!(host_mgr.broadcast_media_frame(media_pkt.clone()).await, 1);
        let received_raw = tokio::time::timeout(Duration::from_secs(3), media_slot.take_next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(BinaryPacket::decode(&received_raw).unwrap(), media_pkt);

        // 1b. P0-3a: Early initial frame arriving BEFORE register_remote_media_stream must be
        //     retained (keeping latest frame) and delivered immediately upon registration.
        let early_old = BinaryPacket {
            kind: BinaryChannelKind::MediaFrame,
            stream_id: 88,
            seq: 1,
            payload: vec![0x11, 0x01, 0x00, 0x64],
        };
        let early_latest = BinaryPacket {
            kind: BinaryChannelKind::MediaFrame,
            stream_id: 88,
            seq: 2,
            payload: vec![0x11, 0x01, 0x00, 0xc8],
        };
        assert_eq!(host_mgr.broadcast_media_frame(early_old).await, 1);
        assert_eq!(host_mgr.broadcast_media_frame(early_latest.clone()).await, 1);
        tokio::time::sleep(Duration::from_millis(80)).await;
        let early_slot = client_mgr.register_remote_media_stream(88).await.unwrap();
        let early_got = tokio::time::timeout(Duration::from_secs(3), early_slot.take_next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(BinaryPacket::decode(&early_got).unwrap(), early_latest);
        client_mgr.unregister_remote_media_stream(88).await;

        // 2. Verify client -> host MediaInput delivery
        let input_pkt = BinaryPacket {
            kind: BinaryChannelKind::MediaInput,
            stream_id: 77,
            seq: 1,
            payload: vec![1, 0, 0, 0, 5, 0, 0, 0, 9, 0, 4, 0, 1],
        };
        client_mgr
            .send_remote_binary_raw(input_pkt.encode())
            .await
            .unwrap();
        let got_input = tokio::time::timeout(Duration::from_secs(3), input_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got_input, input_pkt);

        // 3. Verify Phase 4 cross-WSS TCP port forwarding works for allowed loopback port
        let fwd = client_mgr.open_tcp_forward(dummy_port).await.unwrap();
        assert_eq!(fwd.remote_port, dummy_port);
        let mut local_cli = TcpStream::connect(("127.0.0.1", fwd.local_port))
            .await
            .unwrap();
        local_cli.write_all(b"PING-HOME").await.unwrap();
        let mut reply = Vec::new();
        tokio::time::timeout(Duration::from_secs(3), local_cli.read_to_end(&mut reply))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply, b"HTTP/1.1 200 OK\r\n\r\nPING-HOME");
        client_mgr.stop_tcp_forward(dummy_port).await.unwrap();

        // 4. Verify blocked host control-plane port is rejected by the host tunnel guard
        let blocked_fwd = client_mgr.open_tcp_forward(blocked_port).await.unwrap();
        let mut blocked_cli = TcpStream::connect(("127.0.0.1", blocked_fwd.local_port))
            .await
            .unwrap();
        let mut blocked_buf = [0u8; 32];
        let n = tokio::time::timeout(Duration::from_secs(3), blocked_cli.read(&mut blocked_buf))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(n, 0, "blocked control port must be immediately closed by host");

        srv_task.abort();
        drop(blocked_srv);
        client_mgr.disconnect_remote().await;
        // Wait briefly for host to observe WSS close and verify P0-3b returns 0 active clients
        let mut zero_clients = false;
        for _ in 0..20 {
            if host_mgr.broadcast_media_frame(media_pkt.clone()).await == 0 {
                zero_clients = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(zero_clients, "broadcast_media_frame must report 0 once client disconnects");
        host_mgr.stop_host_server().await;
        let _ = std::fs::remove_dir_all(host_dir);
        let _ = std::fs::remove_dir_all(client_dir);
    }

    #[tokio::test]
    async fn disconnect_client_preserves_trusted_clients_and_allows_reconnect_without_repairing() {
        let host_dir =
            std::env::temp_dir().join(format!("anticode-rw-disc-host-{}", Uuid::new_v4()));
        let cli1_dir =
            std::env::temp_dir().join(format!("anticode-rw-disc-cli1-{}", Uuid::new_v4()));
        let cli2_dir =
            std::env::temp_dir().join(format!("anticode-rw-disc-cli2-{}", Uuid::new_v4()));

        let host_mgr = RemoteWorkspaceManager::new(host_dir.clone());
        let cli1_mgr = RemoteWorkspaceManager::new(cli1_dir.clone());
        let cli2_mgr = RemoteWorkspaceManager::new(cli2_dir.clone());
        host_mgr
            .attach(Arc::new(EchoDispatcher), None, None)
            .await;
        cli1_mgr
            .attach(Arc::new(EchoDispatcher), None, None)
            .await;
        cli2_mgr
            .attach(Arc::new(EchoDispatcher), None, None)
            .await;

        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let host_port = probe.local_addr().unwrap().port();
        drop(probe);

        host_mgr
            .update_host_config(RemoteHostConfig {
                enabled: true,
                port: host_port,
                bind_host: "127.0.0.1".into(),
                public_address: format!("127.0.0.1:{host_port}"),
                host_name: "家里主机".into(),
                allow_snapshot_handoff: true,
            })
            .await
            .unwrap();

        // Pair and connect client 1
        let invite1 = host_mgr
            .create_pairing_invite()
            .await
            .unwrap()
            .active_invite
            .unwrap();
        let c1_st = cli1_mgr
            .connect_remote(RemoteConnectInput {
                profile_id: None,
                invite_uri: Some(invite1.uri),
                address: None,
                pair_code: None,
                fingerprint: None,
                client_name: Some("公司电脑A".into()),
            })
            .await
            .unwrap();
        let c1_profile_id = c1_st.client_session.unwrap().profile_id;

        // Pair and connect client 2
        let invite2 = host_mgr
            .create_pairing_invite()
            .await
            .unwrap()
            .active_invite
            .unwrap();
        cli2_mgr
            .connect_remote(RemoteConnectInput {
                profile_id: None,
                invite_uri: Some(invite2.uri),
                address: None,
                pair_code: None,
                fingerprint: None,
                client_name: Some("公司电脑B".into()),
            })
            .await
            .unwrap();

        let before = host_mgr.status().await.unwrap();
        assert_eq!(before.connected_clients.len(), 2);
        assert_eq!(before.trusted_clients.len(), 2);
        assert_eq!(
            host_mgr.connected_client_count_handle().load(Ordering::SeqCst),
            2
        );

        let c1_id = before
            .connected_clients
            .iter()
            .find(|c| c.name == "公司电脑A")
            .unwrap()
            .id
            .clone();

        // 1. Gently disconnect ONLY client 1 -> client 2 remains connected, both trusted_clients stay
        let after_one = host_mgr.disconnect_client(Some(&c1_id)).await.unwrap();
        assert_eq!(after_one.connected_clients.len(), 1);
        assert_eq!(after_one.connected_clients[0].name, "公司电脑B");
        assert_eq!(after_one.trusted_clients.len(), 2);
        assert_eq!(
            host_mgr.connected_client_count_handle().load(Ordering::SeqCst),
            1
        );

        // 2. Client 1 can reconnect immediately using its saved profile (no re-pairing required)
        tokio::time::sleep(Duration::from_millis(60)).await;
        let reconnected = cli1_mgr
            .connect_remote(RemoteConnectInput {
                profile_id: Some(c1_profile_id),
                invite_uri: None,
                address: None,
                pair_code: None,
                fingerprint: None,
                client_name: None,
            })
            .await
            .unwrap();
        assert!(reconnected.client_session.is_some());
        assert_eq!(host_mgr.status().await.unwrap().connected_clients.len(), 2);

        // 3. disconnect_client(None) disconnects ALL online clients while keeping ALL trusted_clients
        let after_all = host_mgr.disconnect_client(None).await.unwrap();
        assert!(after_all.connected_clients.is_empty());
        assert_eq!(after_all.trusted_clients.len(), 2);
        assert_eq!(
            host_mgr.connected_client_count_handle().load(Ordering::SeqCst),
            0
        );

        cli1_mgr.disconnect_remote().await;
        cli2_mgr.disconnect_remote().await;
        host_mgr.stop_host_server().await;
        let _ = std::fs::remove_dir_all(host_dir);
        let _ = std::fs::remove_dir_all(cli1_dir);
        let _ = std::fs::remove_dir_all(cli2_dir);
    }
}
