//! Native Rust BaoCode Link v2 (`baocode/link/2`) Mobile Link module for AntiCode.
//!
//! Architecture:
//! - [`frame`]: 5-byte framed messages with raw-deflate compression & 32 MiB zip-bomb protection.
//! - [`pairing`]: Ed25519 identity, `baocode://pair?d=...` QR offers, 12-digit safety code, 0600 persistence.
//! - [`peer`]: QUIC control + bulk stream RPC/event framing over `iroh::endpoint::Connection`.
//! - [`bridge`]: Multi-host projects, conversations, live chat/streaming, approvals, choices & quota pool bridge.
//! - [`MobileLinkManager`]: Iroh endpoint lifecycle, relay status monitoring, QR pairing & push notifications.

pub mod bridge;
pub mod frame;
pub mod pairing;
pub mod peer;

use anyhow::{Context, Result};
use bridge::{
    MobileHostBackend, MobileSessionBridge, SessionActivityCallback, SessionActivityEvent,
    SummaryStatusKind, classify_summary_status,
};
use iroh::{
    Endpoint, RelayMap, RelayMode, RelayUrl, SecretKey,
    endpoint::{BindOpts, IdleTimeout, NetReportConfig, QuicTransportConfig, presets},
};
use pairing::{
    ActivePairingOffer, DEFAULT_OFFER_TTL_MS, DEFAULT_PUSH_ENDPOINT, DesktopIdentity, LINK_ALPN,
    MobileLinkConfig, MobileRelayMode, PairedPhone, PhonePushConfig, constant_time_eq,
    decode_b64url, desktop_kind, desktop_system_label, load_persisted_state, now_epoch_ms,
    random_bytes, safety_code, save_persisted_state, select_advertised_addrs,
};
use peer::{AcceptedPeer, ConnectionPathInfo, LinkPeerHandle, LinkRpcError, link_errors};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    net::{Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4, SocketAddrV6},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{Mutex, RwLock, oneshot};

const DEFAULT_PUSH_WATCH_INTERVAL: Duration = Duration::from_secs(1);
const MAX_PHONE_DRAFT_ALIASES: usize = 64;
const STALE_RAN_TTL_MS: u64 = 10_000;

pub type StatusChangeCallback = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePairingOfferView {
    pub uri: String,
    pub qr_svg: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairingView {
    pub phone_id: String,
    pub name: String,
    pub system: String,
    pub safety_code: Vec<String>,
    pub needs_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedPhoneView {
    pub id: String,
    pub name: String,
    pub system: String,
    pub away: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<ConnectionPathInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileLinkStatus {
    pub enabled: bool,
    /// `"offline"` | `"starting"` | `"online"` | `"degraded"` | `"error"`
    pub transport_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub device_id: String,
    pub device_name: String,
    pub fingerprint: String,
    pub config: MobileLinkConfig,
    pub relay_connected: bool,
    pub relay_url: Option<String>,
    pub addrs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offer: Option<MobilePairingOfferView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_pairing: Option<PendingPairingView>,
    pub paired_phones: Vec<PairedPhone>,
    pub connected_phones: Vec<ConnectedPhoneView>,
}

struct ActiveConnection {
    phone_id: String,
    phone_key: [u8; 32],
    name: String,
    system: String,
    peer: LinkPeerHandle,
    bridge: Option<Arc<MobileSessionBridge>>,
    away: bool,
}

struct PendingApprovalState {
    phone_id: String,
    phone_key: [u8; 32],
    name: String,
    system: String,
    code: Vec<String>,
    needs_approval: bool,
    /// If `needs_approval == true`, resolved when the desktop user clicks Approve/Reject.
    decision_tx: Option<oneshot::Sender<bool>>,
}

struct RunningTransport {
    endpoint: Endpoint,
    stop_tx: tokio::sync::watch::Sender<bool>,
}

struct InnerState {
    loaded: bool,
    identity: DesktopIdentity,
    config: MobileLinkConfig,
    phones: Vec<PairedPhone>,
    transport_status: String,
    last_error: Option<String>,
    relay_connected: bool,
    relay_url: Option<String>,
    discovered_addrs: Vec<SocketAddr>,
    offer: Option<ActivePairingOffer>,
    pending_pairing: Option<PendingApprovalState>,
    connections: HashMap<String, ActiveConnection>,
    transport: Option<RunningTransport>,
    push_stop_tx: Option<tokio::sync::watch::Sender<bool>>,
}

#[derive(Default)]
struct PushActivityState {
    /// `real_sid -> ready_after_ms`: sessions observed running or recently dispatched.
    /// `ready_after_ms == 0` means running was directly observed; a non-zero timestamp
    /// adds a short grace window after dispatch before treating an `idle` poll as done.
    ran_sessions: HashMap<String, u64>,
    /// `real_sid` manually stopped or observed canceled since the previous watcher tick.
    canceled_sessions: HashSet<String>,
    /// `phone_id -> (real_sid -> draft_sid)` so away push keys match the id held by that phone.
    phone_draft_aliases: HashMap<String, HashMap<String, String>>,
}

#[derive(Default)]
struct PushWatcherState {
    prev_status: HashMap<String, SummaryStatusKind>,
    seeded: bool,
}

struct PushTarget {
    phone_id: String,
    push: PhonePushConfig,
}

pub struct MobileLinkManager {
    config_dir: PathBuf,
    backend: RwLock<Option<Arc<dyn MobileHostBackend>>>,
    on_status_change: RwLock<Option<StatusChangeCallback>>,
    http: reqwest::Client,
    push_endpoint: RwLock<String>,
    push_watch_interval: RwLock<Duration>,
    push_activity: std::sync::Mutex<PushActivityState>,
    inner: Mutex<InnerState>,
}

impl MobileLinkManager {
    pub fn new(config_dir: PathBuf) -> Arc<Self> {
        let placeholder_identity = DesktopIdentity::from_seed([0u8; 32]);
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Arc::new(Self {
            config_dir,
            backend: RwLock::new(None),
            on_status_change: RwLock::new(None),
            http,
            push_endpoint: RwLock::new(DEFAULT_PUSH_ENDPOINT.to_owned()),
            push_watch_interval: RwLock::new(DEFAULT_PUSH_WATCH_INTERVAL),
            push_activity: std::sync::Mutex::new(PushActivityState::default()),
            inner: Mutex::new(InnerState {
                loaded: false,
                identity: placeholder_identity,
                config: MobileLinkConfig::default(),
                phones: Vec::new(),
                transport_status: "offline".to_owned(),
                last_error: None,
                relay_connected: false,
                relay_url: None,
                discovered_addrs: Vec::new(),
                offer: None,
                pending_pairing: None,
                connections: HashMap::new(),
                transport: None,
                push_stop_tx: None,
            }),
        })
    }

    pub async fn set_push_endpoint(&self, endpoint: impl Into<String>) {
        let endpoint = endpoint.into();
        let trimmed = endpoint.trim();
        *self.push_endpoint.write().await = if trimmed.is_empty() {
            DEFAULT_PUSH_ENDPOINT.to_owned()
        } else {
            trimmed.to_owned()
        };
    }

    #[cfg(test)]
    async fn set_push_watch_interval(&self, interval: Duration) {
        *self.push_watch_interval.write().await = interval.max(Duration::from_millis(10));
    }

    fn dispatch_grace_ms(&self) -> u64 {
        let interval = self
            .push_watch_interval
            .try_read()
            .map(|d| *d)
            .unwrap_or(DEFAULT_PUSH_WATCH_INTERVAL);
        (interval.as_millis() as u64 / 2).min(500)
    }

    fn make_activity_callback(self: &Arc<Self>, phone_id: String) -> SessionActivityCallback {
        let mgr = Arc::clone(self);
        Arc::new(move |event| {
            let mut act = mgr
                .push_activity
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            match event {
                SessionActivityEvent::Dispatched { real_session_id } => {
                    act.canceled_sessions.remove(&real_session_id);
                    let ready_after = now_epoch_ms().saturating_add(mgr.dispatch_grace_ms());
                    act.ran_sessions
                        .entry(real_session_id)
                        .and_modify(|ts| {
                            if *ts > ready_after {
                                *ts = ready_after;
                            }
                        })
                        .or_insert(ready_after);
                }
                SessionActivityEvent::ObservedRunning { real_session_id } => {
                    act.canceled_sessions.remove(&real_session_id);
                    act.ran_sessions.insert(real_session_id, 0);
                }
                SessionActivityEvent::Canceled { real_session_id } => {
                    act.ran_sessions.remove(&real_session_id);
                    act.canceled_sessions.insert(real_session_id);
                }
                SessionActivityEvent::DraftMapped {
                    real_session_id,
                    draft_session_id,
                } => {
                    let map = act.phone_draft_aliases.entry(phone_id.clone()).or_default();
                    if map.len() >= MAX_PHONE_DRAFT_ALIASES {
                        map.clear();
                    }
                    map.insert(real_session_id, draft_session_id);
                }
            }
        })
    }

    fn clear_phone_draft_aliases(&self, phone_id: &str) {
        let mut act = self
            .push_activity
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        act.phone_draft_aliases.remove(phone_id);
    }

    fn resolve_push_session_id(&self, phone_id: &str, real_session_id: &str) -> String {
        let act = self
            .push_activity
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        act.phone_draft_aliases
            .get(phone_id)
            .and_then(|m| m.get(real_session_id))
            .cloned()
            .unwrap_or_else(|| real_session_id.to_owned())
    }

    pub async fn attach_backend(
        self: &Arc<Self>,
        backend: Arc<dyn MobileHostBackend>,
        on_status_change: Option<StatusChangeCallback>,
    ) {
        *self.backend.write().await = Some(backend);
        *self.on_status_change.write().await = on_status_change;
        if let Err(err) = self.ensure_loaded().await {
            crate::logging::error(&format!("mobile_link load failed: {err:#}"));
            return;
        }
        let auto_start = self.inner.lock().await.config.enabled;
        if auto_start
            && let Err(err) = self.start_transport().await
        {
            crate::logging::error(&format!("mobile_link auto-start failed: {err:#}"));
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
        let (identity, config, phones) = load_persisted_state(&self.config_dir).await?;
        let mut inner = self.inner.lock().await;
        if !inner.loaded {
            inner.identity = identity;
            inner.config = config;
            inner.phones = phones;
            inner.loaded = true;
        }
        Ok(())
    }

    async fn persist_locked(&self, inner: &InnerState) -> Result<()> {
        save_persisted_state(&self.config_dir, &inner.identity, &inner.config, &inner.phones).await
    }

    pub async fn status(self: &Arc<Self>) -> Result<MobileLinkStatus> {
        self.ensure_loaded().await?;
        let mut inner = self.inner.lock().await;
        if inner
            .offer
            .as_ref()
            .is_some_and(ActivePairingOffer::is_expired)
        {
            inner.offer = None;
        }
        let addrs = select_advertised_addrs(
            &inner.discovered_addrs,
            (!inner.config.public_address.is_empty())
                .then_some(inner.config.public_address.as_str()),
        );
        let offer_view = inner.offer.as_ref().and_then(|o| {
            let qr_svg = o.qr_svg().ok()?;
            Some(MobilePairingOfferView {
                uri: o.uri(),
                qr_svg,
                expires_at_ms: o.expires_at_ms,
            })
        });
        let pending_view = inner.pending_pairing.as_ref().map(|p| PendingPairingView {
            phone_id: p.phone_id.clone(),
            name: p.name.clone(),
            system: p.system.clone(),
            safety_code: p.code.clone(),
            needs_approval: p.needs_approval,
        });
        let connected_phones: Vec<ConnectedPhoneView> = inner
            .connections
            .values()
            .filter(|c| c.bridge.is_some())
            .map(|c| ConnectedPhoneView {
                id: c.phone_id.clone(),
                name: c.name.clone(),
                system: c.system.clone(),
                away: c.away,
                path: c.peer.path(),
            })
            .collect();

        Ok(MobileLinkStatus {
            enabled: inner.config.enabled,
            transport_status: inner.transport_status.clone(),
            last_error: inner.last_error.clone(),
            device_id: inner.identity.id(),
            device_name: inner.config.effective_device_name(),
            fingerprint: inner.identity.fingerprint(),
            config: inner.config.clone(),
            relay_connected: inner.relay_connected,
            relay_url: inner.relay_url.clone(),
            addrs,
            offer: offer_view,
            pending_pairing: pending_view,
            paired_phones: inner.phones.clone(),
            connected_phones,
        })
    }

    pub async fn update_config(
        self: &Arc<Self>,
        new_config: MobileLinkConfig,
    ) -> Result<MobileLinkStatus> {
        self.ensure_loaded().await?;
        let normalized = new_config.normalized();
        let (was_enabled, transport_changed) = {
            let mut inner = self.inner.lock().await;
            let was_enabled = inner.config.enabled;
            let changed = inner.config.relay_mode != normalized.relay_mode
                || inner.config.direct_port != normalized.direct_port
                || inner.config.custom_relays != normalized.custom_relays
                || inner.config.public_address != normalized.public_address;
            inner.config = normalized.clone();
            self.persist_locked(&inner).await?;
            (was_enabled, changed)
        };

        if normalized.enabled {
            if !was_enabled || transport_changed {
                self.stop_transport().await;
                if let Err(err) = self.start_transport().await {
                    let mut inner = self.inner.lock().await;
                    inner.transport_status = "error".to_owned();
                    inner.last_error = Some(format!("{err:#}"));
                }
            } else {
                self.sync_push_watcher().await;
            }
        } else if was_enabled {
            self.stop_transport().await;
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn start_pairing(self: &Arc<Self>) -> Result<MobileLinkStatus> {
        self.ensure_loaded().await?;
        let need_start = {
            let mut inner = self.inner.lock().await;
            if !inner.config.enabled {
                inner.config.enabled = true;
                self.persist_locked(&inner).await?;
            }
            inner.transport.is_none()
        };
        if need_start {
            self.start_transport().await?;
            // Give iroh up to 1.2s to collect initial LAN/STUN addresses and home relay.
            for _ in 0..6 {
                let ready = {
                    let inner = self.inner.lock().await;
                    let direct = inner.config.relay_mode == MobileRelayMode::Direct;
                    !inner.discovered_addrs.is_empty() && (direct || inner.relay_url.is_some())
                };
                if ready {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
        let token = random_bytes::<16>()?;
        {
            let mut inner = self.inner.lock().await;
            let addrs = select_advertised_addrs(
                &inner.discovered_addrs,
                (!inner.config.public_address.is_empty())
                    .then_some(inner.config.public_address.as_str()),
            );
            let direct = inner.config.relay_mode == MobileRelayMode::Direct;
            let relays = build_effective_relays_locked(&inner);
            inner.offer = Some(ActivePairingOffer {
                name: inner.config.effective_device_name(),
                public_key: inner.identity.public_key,
                token,
                expires_at_ms: now_epoch_ms() + DEFAULT_OFFER_TTL_MS,
                relays,
                addrs,
                direct,
            });
            inner.pending_pairing = None;
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn cancel_pairing(self: &Arc<Self>) -> Result<MobileLinkStatus> {
        self.ensure_loaded().await?;
        {
            let mut inner = self.inner.lock().await;
            inner.offer = None;
            if let Some(mut pending) = inner.pending_pairing.take()
                && let Some(tx) = pending.decision_tx.take()
            {
                let _ = tx.send(false);
            }
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn resolve_pending_pairing(
        self: &Arc<Self>,
        approve: bool,
    ) -> Result<MobileLinkStatus> {
        self.ensure_loaded().await?;
        {
            let mut inner = self.inner.lock().await;
            if let Some(mut pending) = inner.pending_pairing.take()
                && let Some(tx) = pending.decision_tx.take()
            {
                let _ = tx.send(approve);
            }
        }
        self.notify_ui().await;
        self.status().await
    }

    pub async fn unpair_phone(self: &Arc<Self>, phone_id: &str) -> Result<MobileLinkStatus> {
        self.ensure_loaded().await?;
        let removed_conn = {
            let mut inner = self.inner.lock().await;
            inner.phones.retain(|p| p.id != phone_id);
            self.persist_locked(&inner).await?;
            inner.connections.remove(phone_id)
        };
        if let Some(conn) = removed_conn {
            if let Some(bridge) = conn.bridge {
                bridge.dispose().await;
            }
            conn.peer.close();
        }
        self.clear_phone_draft_aliases(phone_id);
        self.sync_push_watcher().await;
        self.notify_ui().await;
        self.status().await
    }

    pub async fn start_transport(self: &Arc<Self>) -> Result<()> {
        self.ensure_loaded().await?;
        self.stop_transport().await;

        let (identity, config) = {
            let mut inner = self.inner.lock().await;
            inner.transport_status = "starting".to_owned();
            inner.last_error = None;
            (inner.identity.clone(), inner.config.clone())
        };
        self.notify_ui().await;

        let relays_str = config.effective_relays();
        let strict_port = config.relay_mode == MobileRelayMode::Direct;
        let endpoint = match bind_iroh_endpoint(&identity, &relays_str, config.direct_port).await {
            Ok(ep) => ep,
            Err(_) if !strict_port && config.direct_port != 0 => {
                bind_iroh_endpoint(&identity, &relays_str, 0)
                    .await
                    .context("Binding iroh endpoint on ephemeral UDP port")?
            }
            Err(err) => {
                let mut inner = self.inner.lock().await;
                inner.transport_status = "error".to_owned();
                inner.last_error = Some(format!("{err:#}"));
                drop(inner);
                self.notify_ui().await;
                return Err(err);
            }
        };

        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let initial_addrs: Vec<SocketAddr> = endpoint.addr().ip_addrs().copied().collect();
        let initial_relay = endpoint
            .addr()
            .relay_urls()
            .next()
            .map(|u| u.to_string().trim_end_matches('/').to_owned());

        {
            let mut inner = self.inner.lock().await;
            inner.discovered_addrs = initial_addrs;
            inner.relay_url = initial_relay.clone();
            inner.relay_connected =
                config.relay_mode == MobileRelayMode::Direct || initial_relay.is_some();
            inner.transport_status =
                if config.relay_mode == MobileRelayMode::Direct || initial_relay.is_some() {
                    "online".to_owned()
                } else {
                    "starting".to_owned()
                };
            inner.transport = Some(RunningTransport {
                endpoint: endpoint.clone(),
                stop_tx,
            });
        }

        // Spawn accept loop
        let mgr_accept = Arc::clone(self);
        let ep_accept = endpoint.clone();
        let mut rx_accept = stop_rx.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = rx_accept.changed() => {
                        if *rx_accept.borrow() { break; }
                    }
                    incoming = ep_accept.accept() => {
                        let Some(incoming) = incoming else { break };
                        let mgr = Arc::clone(&mgr_accept);
                        tokio::spawn(async move {
                            if let Ok(Ok(conn)) = tokio::time::timeout(Duration::from_secs(20), incoming).await {
                                mgr.handle_incoming_connection(conn).await;
                            }
                        });
                    }
                }
            }
        });

        // Spawn address & relay status watcher
        let mgr_watch = Arc::clone(self);
        let ep_watch = endpoint.clone();
        let mut rx_watch = stop_rx;
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(2));
            loop {
                tokio::select! {
                    _ = rx_watch.changed() => {
                        if *rx_watch.borrow() { break; }
                    }
                    _ = ticker.tick() => {
                        let addr = ep_watch.addr();
                        let ips: Vec<SocketAddr> = addr.ip_addrs().copied().collect();
                        let relay = addr
                            .relay_urls()
                            .next()
                            .map(|u| u.to_string().trim_end_matches('/').to_owned());
                        let mut changed = false;
                        {
                            let mut inner = mgr_watch.inner.lock().await;
                            let direct = inner.config.relay_mode == MobileRelayMode::Direct;
                            if inner.discovered_addrs != ips {
                                inner.discovered_addrs = ips;
                                changed = true;
                            }
                            if inner.relay_url != relay {
                                inner.relay_url = relay.clone();
                                changed = true;
                            }
                            let relay_ok = direct || relay.is_some();
                            if inner.relay_connected != relay_ok {
                                inner.relay_connected = relay_ok;
                                changed = true;
                            }
                            let next_status = if relay_ok { "online" } else { "degraded" };
                            if inner.transport_status != next_status {
                                inner.transport_status = next_status.to_owned();
                                changed = true;
                            }
                            // Refresh active pairing offer addresses and relays dynamically as LAN/STUN/relay arrive
                            let new_addrs = select_advertised_addrs(
                                &inner.discovered_addrs,
                                (!inner.config.public_address.is_empty())
                                    .then_some(inner.config.public_address.as_str()),
                            );
                            let new_relays = build_effective_relays_locked(&inner);
                            if let Some(ref mut offer) = inner.offer {
                                if offer.addrs != new_addrs {
                                    offer.addrs = new_addrs;
                                    changed = true;
                                }
                                if offer.relays != new_relays {
                                    offer.relays = new_relays;
                                    changed = true;
                                }
                            }
                        }
                        if changed {
                            mgr_watch.notify_ui().await;
                        }
                    }
                }
            }
        });

        self.sync_push_watcher().await;
        self.notify_ui().await;
        Ok(())
    }

    pub async fn stop_transport(&self) {
        let (transport, conns, push_stop) = {
            let mut inner = self.inner.lock().await;
            inner.transport_status = "offline".to_owned();
            inner.relay_connected = false;
            inner.relay_url = None;
            inner.offer = None;
            if let Some(mut pending) = inner.pending_pairing.take()
                && let Some(tx) = pending.decision_tx.take()
            {
                let _ = tx.send(false);
            }
            (
                inner.transport.take(),
                std::mem::take(&mut inner.connections),
                inner.push_stop_tx.take(),
            )
        };
        if let Some(tx) = push_stop {
            let _ = tx.send(true);
        }
        for (_, conn) in conns {
            if let Some(bridge) = conn.bridge {
                bridge.dispose().await;
            }
            conn.peer.close();
        }
        if let Some(t) = transport {
            let _ = t.stop_tx.send(true);
            let _ = tokio::time::timeout(Duration::from_secs(2), t.endpoint.close()).await;
        }
    }

    fn build_device_info_locked(inner: &InnerState) -> Value {
        let direct = inner.config.relay_mode == MobileRelayMode::Direct;
        let relays = build_effective_relays_locked(inner);
        let addrs = select_advertised_addrs(
            &inner.discovered_addrs,
            (!inner.config.public_address.is_empty())
                .then_some(inner.config.public_address.as_str()),
        );
        let mut info = json!({
            "name": inner.config.effective_device_name(),
            "kind": desktop_kind(),
            "system": desktop_system_label(),
            "laptop": true,
            "relays": relays,
            "addrs": addrs,
        });
        if direct {
            info["direct"] = json!(true);
        }
        info
    }

    async fn handle_incoming_connection(self: &Arc<Self>, conn: iroh::endpoint::Connection) {
        let accepted = match AcceptedPeer::accept(conn).await {
            Ok(p) => p,
            Err(err) => {
                crate::logging::info(&format!("mobile_link incoming peer rejected: {err:#}"));
                return;
            }
        };
        let remote_id = accepted.handle.remote_id.clone();
        let remote_key = accepted.handle.remote_key;
        let peer_handle = accepted.handle.clone();

        {
            let mut inner = self.inner.lock().await;
            if let Some(old) = inner.connections.remove(&remote_id) {
                if let Some(b) = old.bridge {
                    tokio::spawn(async move { b.dispose().await });
                }
                old.peer.close();
            }
            inner.connections.insert(
                remote_id.clone(),
                ActiveConnection {
                    phone_id: remote_id.clone(),
                    phone_key: remote_key,
                    name: String::new(),
                    system: String::new(),
                    peer: peer_handle.clone(),
                    bridge: None,
                    away: false,
                },
            );
        }

        let mgr = Arc::clone(self);
        let rid = remote_id.clone();
        let rpc_handler: peer::RpcHandler = Arc::new(move |method, params| {
            let mgr = Arc::clone(&mgr);
            let rid = rid.clone();
            Box::pin(async move { mgr.dispatch_peer_rpc(&rid, method, params).await })
        });

        accepted.run(rpc_handler, None).await;

        // Cleanup on disconnect
        let removed = {
            let mut inner = self.inner.lock().await;
            let removed = inner.connections.remove(&remote_id);
            if inner
                .pending_pairing
                .as_ref()
                .is_some_and(|p| p.phone_id == remote_id)
                && let Some(mut p) = inner.pending_pairing.take()
                && let Some(tx) = p.decision_tx.take()
            {
                let _ = tx.send(false);
            }
            removed
        };
        if let Some(c) = removed
            && let Some(b) = c.bridge
        {
            b.dispose().await;
        }
        self.notify_ui().await;
    }

    async fn dispatch_peer_rpc(
        self: &Arc<Self>,
        phone_id: &str,
        method: String,
        params: Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        match method.as_str() {
            "hello" => self.rpc_hello(phone_id, &params).await,
            "confirm" => self.rpc_confirm(phone_id).await,
            "unpair" => {
                let _ = self.unpair_phone(phone_id).await;
                Ok(Value::Null)
            }
            "push" => {
                self.rpc_push(phone_id, &params).await;
                Ok(Value::Null)
            }
            "away" => {
                let away = params.get("away").and_then(Value::as_bool).unwrap_or(false);
                if let Some(c) = self.inner.lock().await.connections.get_mut(phone_id) {
                    c.away = away;
                }
                self.notify_ui().await;
                Ok(Value::Null)
            }
            "setMe" => Ok(Value::Null),
            _ => {
                let bridge = {
                    let inner = self.inner.lock().await;
                    inner
                        .connections
                        .get(phone_id)
                        .and_then(|c| c.bridge.clone())
                };
                let Some(bridge) = bridge else {
                    return Err(LinkRpcError::new(
                        link_errors::UNPAIRED,
                        "Device is not paired yet.",
                    ));
                };
                bridge.handle_rpc(&method, params).await
            }
        }
    }

    async fn rpc_hello(
        self: &Arc<Self>,
        phone_id: &str,
        params: &Map<String, Value>,
    ) -> std::result::Result<Value, LinkRpcError> {
        let phone_name = params
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("BaoCode Phone")
            .trim()
            .to_owned();
        let phone_system = params
            .get("system")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_owned();
        let token_str = params.get("token").and_then(Value::as_str);
        let request_nearby = params.get("request").and_then(Value::as_bool) == Some(true);

        let backend = self.backend.read().await.clone().ok_or_else(|| {
            LinkRpcError::new(link_errors::FAILED, "Host backend is not ready.")
        })?;

        let mut inner = self.inner.lock().await;
        let device_info = Self::build_device_info_locked(&inner);

        let Some(conn_key) = inner.connections.get(phone_id).map(|c| c.phone_key) else {
            return Err(LinkRpcError::new(link_errors::FAILED, "Connection missing."));
        };
        if let Some(conn) = inner.connections.get_mut(phone_id) {
            conn.name = phone_name.clone();
            conn.system = phone_system.clone();
        }

        // Case 1: Already paired phone reconnects
        if let Some(existing) = inner.phones.iter_mut().find(|p| p.id == phone_id) {
            if !phone_name.is_empty() {
                existing.name = phone_name;
            }
            if !phone_system.is_empty() {
                existing.system = phone_system;
            }
            existing.last_seen_ms = Some(now_epoch_ms());
            let _ = self.persist_locked(&inner).await;
            let peer = inner.connections[phone_id].peer.clone();
            let device_fn = self.make_device_info_fn();
            self.clear_phone_draft_aliases(phone_id);
            let activity_cb = self.make_activity_callback(phone_id.to_owned());
            let bridge =
                MobileSessionBridge::new_with_activity(backend, device_fn, peer, Some(activity_cb));
            if let Some(conn) = inner.connections.get_mut(phone_id) {
                conn.bridge = Some(bridge);
            }
            drop(inner);
            self.sync_push_watcher().await;
            self.notify_ui().await;
            return Ok(json!({ "device": device_info }));
        }

        // Case 2: New phone pairing via QR token or nearby request
        if inner
            .offer
            .as_ref()
            .is_some_and(ActivePairingOffer::is_expired)
        {
            inner.offer = None;
        }
        let Some(offer) = inner.offer.clone() else {
            return Err(LinkRpcError::new(
                if token_str.is_some() || request_nearby {
                    link_errors::NOT_PAIRING
                } else {
                    link_errors::UNPAIRED
                },
                "Desktop is not currently pairing.",
            ));
        };

        if let Some(ref existing_pending) = inner.pending_pairing
            && existing_pending.phone_id != phone_id
        {
            return Err(LinkRpcError::new(
                link_errors::BUSY,
                "Another phone is currently pairing.",
            ));
        }

        let needs_approval = if let Some(tok) = token_str {
            let provided = decode_b64url(tok).map_err(|_| {
                LinkRpcError::new(link_errors::BAD_TOKEN, "Invalid pairing token.")
            })?;
            if !constant_time_eq(&provided, &offer.token) {
                return Err(LinkRpcError::new(
                    link_errors::BAD_TOKEN,
                    "Pairing token mismatch.",
                ));
            }
            false
        } else if request_nearby {
            true
        } else {
            return Err(LinkRpcError::new(
                link_errors::UNPAIRED,
                "Device is not paired.",
            ));
        };

        let code = safety_code(&inner.identity.public_key, &conn_key);
        inner.pending_pairing = Some(PendingApprovalState {
            phone_id: phone_id.to_owned(),
            phone_key: conn_key,
            name: phone_name,
            system: phone_system,
            code,
            needs_approval,
            decision_tx: None,
        });
        drop(inner);
        self.notify_ui().await;

        let mut reply = json!({
            "device": device_info,
            "pairing": true,
        });
        if needs_approval {
            reply["approval"] = json!(true);
        }
        Ok(reply)
    }

    async fn rpc_confirm(
        self: &Arc<Self>,
        phone_id: &str,
    ) -> std::result::Result<Value, LinkRpcError> {
        let backend = self.backend.read().await.clone().ok_or_else(|| {
            LinkRpcError::new(link_errors::FAILED, "Host backend is not ready.")
        })?;

        let maybe_rx = {
            let mut inner = self.inner.lock().await;
            let Some(pending) = inner.pending_pairing.as_mut() else {
                return Err(LinkRpcError::new(
                    link_errors::NOT_PAIRING,
                    "No pairing in progress.",
                ));
            };
            if pending.phone_id != phone_id {
                return Err(LinkRpcError::new(
                    link_errors::BUSY,
                    "Pairing belongs to another phone.",
                ));
            }
            if pending.needs_approval {
                let (tx, rx) = oneshot::channel();
                pending.decision_tx = Some(tx);
                Some(rx)
            } else {
                None
            }
        };

        if let Some(rx) = maybe_rx {
            let approved = tokio::time::timeout(Duration::from_secs(120), rx)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or(false);
            if !approved {
                let mut inner = self.inner.lock().await;
                if inner
                    .pending_pairing
                    .as_ref()
                    .is_some_and(|p| p.phone_id == phone_id)
                {
                    inner.pending_pairing = None;
                }
                drop(inner);
                self.notify_ui().await;
                return Err(LinkRpcError::new(
                    link_errors::REJECTED,
                    "Pairing was rejected on desktop.",
                ));
            }
        }

        let device_info = {
            let mut inner = self.inner.lock().await;
            let pending = inner
                .pending_pairing
                .take()
                .filter(|p| p.phone_id == phone_id)
                .ok_or_else(|| {
                    LinkRpcError::new(link_errors::NOT_PAIRING, "Pairing was cancelled.")
                })?;
            inner.offer = None;

            let paired = PairedPhone::new(&pending.phone_key, pending.name.clone(), pending.system.clone());
            inner.phones.retain(|p| p.id != paired.id);
            inner.phones.push(paired);
            let _ = self.persist_locked(&inner).await;

            if let Some(conn) = inner.connections.get_mut(phone_id) {
                let peer = conn.peer.clone();
                self.clear_phone_draft_aliases(phone_id);
                let activity_cb = self.make_activity_callback(phone_id.to_owned());
                let bridge = MobileSessionBridge::new_with_activity(
                    backend,
                    self.make_device_info_fn(),
                    peer,
                    Some(activity_cb),
                );
                conn.bridge = Some(bridge);
            }
            Self::build_device_info_locked(&inner)
        };

        self.sync_push_watcher().await;
        self.notify_ui().await;
        Ok(json!({ "device": device_info }))
    }

    async fn rpc_push(self: &Arc<Self>, phone_id: &str, params: &Map<String, Value>) {
        let token = params
            .get("token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let next_push = token.map(|tok| {
            let mut notices = BTreeMap::new();
            if let Some(map) = params.get("notices").and_then(Value::as_object) {
                for (k, v) in map {
                    if let Some(s) = v.as_str() {
                        notices.insert(k.clone(), s.to_owned());
                    }
                }
            }
            PhonePushConfig {
                token: tok,
                sandbox: params.get("sandbox").and_then(Value::as_bool) == Some(true),
                needs_input: params
                    .get("needsInput")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                done: params
                    .get("done")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                notices,
            }
        });

        let log_summary = match &next_push {
            Some(cfg) => format!(
                "mobile_link push registered: phone={} token={} sandbox={} needsInput={} done={}",
                mask_push_token(phone_id),
                mask_push_token(&cfg.token),
                cfg.sandbox,
                cfg.needs_input.as_deref().is_some_and(|s| !s.trim().is_empty()),
                cfg.done.as_deref().is_some_and(|s| !s.trim().is_empty()),
            ),
            None => format!("mobile_link push cleared: phone={}", mask_push_token(phone_id)),
        };

        {
            let mut inner = self.inner.lock().await;
            if let Some(phone) = inner.phones.iter_mut().find(|p| p.id == phone_id) {
                phone.push = next_push;
                let _ = self.persist_locked(&inner).await;
                crate::logging::info(&log_summary);
            }
        }
        self.sync_push_watcher().await;
    }

    fn make_device_info_fn(self: &Arc<Self>) -> Arc<dyn Fn() -> Value + Send + Sync> {
        let mgr = Arc::clone(self);
        Arc::new(move || {
            if let Ok(inner) = mgr.inner.try_lock() {
                Self::build_device_info_locked(&inner)
            } else {
                json!({
                    "name": pairing::default_host_device_name(),
                    "kind": desktop_kind(),
                    "system": desktop_system_label(),
                    "laptop": true,
                    "relays": [],
                    "addrs": [],
                })
            }
        })
    }

    async fn sync_push_watcher(self: &Arc<Self>) {
        let mut inner = self.inner.lock().await;
        let should_run = inner.config.enabled
            && inner.transport.is_some()
            && inner.phones.iter().any(|p| p.push.is_some());

        if should_run && inner.push_stop_tx.is_none() {
            let (tx, rx) = tokio::sync::watch::channel(false);
            inner.push_stop_tx = Some(tx);
            drop(inner);
            Self::spawn_push_watcher(Arc::clone(self), rx);
        } else if !should_run
            && let Some(tx) = inner.push_stop_tx.take()
        {
            let _ = tx.send(true);
        }
    }

    fn spawn_push_watcher(mgr: Arc<Self>, mut stop_rx: tokio::sync::watch::Receiver<bool>) {
        tokio::spawn(async move {
            let mut state = PushWatcherState::default();
            // Seed baseline immediately so short turns right after startup are not missed.
            mgr.poll_push_watcher_once(&mut state).await;
            loop {
                let interval = *mgr.push_watch_interval.read().await;
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() { break; }
                    }
                    _ = tokio::time::sleep(interval) => {
                        if *stop_rx.borrow() { break; }
                        mgr.poll_push_watcher_once(&mut state).await;
                    }
                }
            }
        });
    }

    async fn poll_push_watcher_once(self: &Arc<Self>, state: &mut PushWatcherState) {
        let Some(backend) = self.backend.read().await.clone() else {
            return;
        };
        let seed_started_ms = (!state.seeded).then(now_epoch_ms);
        let Ok(convos) = backend.list_conversations().await else {
            return;
        };
        let mut current: HashMap<String, (SummaryStatusKind, String)> = HashMap::new();
        for c in convos {
            if c.summary.archived {
                continue;
            }
            let sid = bridge::encode_session_id(&c.host, &c.summary.cascade_id);
            let kind = classify_summary_status(&c.summary.status);
            let title = if c.summary.title.trim().is_empty() {
                "对话".to_owned()
            } else {
                c.summary.title.trim().to_owned()
            };
            current.insert(sid, (kind, title));
        }

        if let Some(started_ms) = seed_started_ms {
            {
                let mut act = self
                    .push_activity
                    .lock()
                    .unwrap_or_else(|err| err.into_inner());
                // Drop stale activity predating startup while preserving any fresh dispatch
                // recorded while the initial list_conversations call was in flight.
                act.ran_sessions
                    .retain(|_, ready_after| *ready_after > started_ms);
                act.canceled_sessions.clear();
            }
            state.prev_status = current
                .into_iter()
                .map(|(k, (st, _))| (k, st))
                .collect();
            state.seeded = true;
            return;
        }

        let now_ms = now_epoch_ms();
        let (ready_ran, canceled_now) = {
            let mut act = self
                .push_activity
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            let canceled_now = std::mem::take(&mut act.canceled_sessions);
            let mut ready_ran = HashSet::new();
            act.ran_sessions.retain(|sid, ready_after_ms| {
                match current.get(sid).map(|(st, _)| *st) {
                    Some(SummaryStatusKind::Idle) => {
                        if now_ms >= *ready_after_ms {
                            ready_ran.insert(sid.clone());
                            false
                        } else {
                            // Keep waiting through the short post-dispatch grace window.
                            true
                        }
                    }
                    Some(
                        SummaryStatusKind::Running
                        | SummaryStatusKind::NeedsInput
                        | SummaryStatusKind::Canceled
                        | SummaryStatusKind::Error,
                    ) => false,
                    None => now_ms < ready_after_ms.saturating_add(STALE_RAN_TTL_MS),
                }
            });
            (ready_ran, canceled_now)
        };

        let mut notifications: Vec<(String, &'static str, String)> = Vec::new();
        for (sid, (st, title)) in &current {
            let prev = state.prev_status.get(sid).copied();
            let was_canceled = canceled_now.contains(sid);
            let was_ran = ready_ran.contains(sid);
            if *st == SummaryStatusKind::NeedsInput && prev != Some(SummaryStatusKind::NeedsInput) {
                notifications.push((sid.clone(), "needsInput", title.clone()));
            } else if *st == SummaryStatusKind::Idle
                && !was_canceled
                && (matches!(
                    prev,
                    Some(SummaryStatusKind::Running | SummaryStatusKind::NeedsInput)
                ) || was_ran)
            {
                notifications.push((sid.clone(), "done", title.clone()));
            }
        }

        state.prev_status = current
            .into_iter()
            .map(|(sid, (st, _))| {
                let recorded = if canceled_now.contains(&sid) && st == SummaryStatusKind::Idle {
                    SummaryStatusKind::Canceled
                } else {
                    st
                };
                (sid, recorded)
            })
            .collect();

        for (sid, kind, title) in notifications {
            self.send_push_to_away_phones(&sid, kind, &title).await;
        }
    }

    async fn send_push_to_away_phones(
        self: &Arc<Self>,
        real_session_id: &str,
        kind: &str,
        title: &str,
    ) {
        let (device_id, device_name, targets) = {
            let inner = self.inner.lock().await;
            let targets: Vec<PushTarget> = inner
                .phones
                .iter()
                .filter_map(|p| {
                    let push = p.push.clone()?;
                    let foreground = inner
                        .connections
                        .get(&p.id)
                        .is_some_and(|c| c.bridge.is_some() && !c.away);
                    (!foreground).then(|| PushTarget {
                        phone_id: p.id.clone(),
                        push,
                    })
                })
                .collect();
            (
                inner.identity.id(),
                inner.config.effective_device_name(),
                targets,
            )
        };

        if targets.is_empty() {
            return;
        }
        let endpoint = self.push_endpoint.read().await.clone();

        for target in targets {
            let template = match kind {
                "needsInput" => target.push.needs_input.as_deref(),
                "done" => target.push.done.as_deref(),
                _ => None,
            };
            let Some(tpl) = template.filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            let phone_session_id = self.resolve_push_session_id(&target.phone_id, real_session_id);
            let key = format!("{device_id}/{phone_session_id}");
            let notif_id = push_notification_id_of(&key);
            let body = tpl.replace("{device}", &device_name);
            let mut payload = json!({
                "token": target.push.token,
                "id": notif_id,
                "key": key,
                "title": title,
                "body": body,
            });
            if target.push.sandbox {
                payload["sandbox"] = json!(true);
            }
            let masked = mask_push_token(&target.push.token);
            match self.http.post(&endpoint).json(&payload).send().await {
                Ok(resp) => {
                    let status = resp.status();
                    if status.is_success() {
                        crate::logging::info(&format!(
                            "mobile_link push sent: kind={kind} key={key} id={notif_id} token={masked} status={}",
                            status.as_u16()
                        ));
                    } else if status.as_u16() == 410 {
                        crate::logging::error(&format!(
                            "mobile_link push token expired (410), clearing token={masked} key={key}"
                        ));
                        let cleared = {
                            let mut inner = self.inner.lock().await;
                            let mut any = false;
                            for phone in &mut inner.phones {
                                if phone
                                    .push
                                    .as_ref()
                                    .is_some_and(|p| p.token == target.push.token)
                                {
                                    phone.push = None;
                                    any = true;
                                }
                            }
                            if any {
                                let _ = self.persist_locked(&inner).await;
                            }
                            any
                        };
                        if cleared {
                            self.sync_push_watcher().await;
                        }
                    } else {
                        let body_text = resp.text().await.unwrap_or_default();
                        let summary = summarize_response_body(&body_text, 200);
                        crate::logging::error(&format!(
                            "mobile_link push rejected: status={} kind={kind} key={key} id={notif_id} token={masked} body={summary}",
                            status.as_u16()
                        ));
                    }
                }
                Err(err) => {
                    crate::logging::error(&format!(
                        "mobile_link push request error: kind={kind} key={key} id={notif_id} token={masked} err={err:#}"
                    ));
                }
            }
        }
    }
}

fn build_effective_relays_locked(inner: &InnerState) -> Vec<String> {
    if inner.config.relay_mode == MobileRelayMode::Direct {
        return Vec::new();
    }
    let mut list = Vec::new();
    if let Some(ref r) = inner.relay_url {
        let clean = r.trim_end_matches('/').to_owned();
        if !clean.is_empty() && !list.contains(&clean) {
            list.push(clean);
        }
    }
    for r in inner.config.effective_relays() {
        let clean = r.trim_end_matches('/').to_owned();
        if !clean.is_empty() && !list.contains(&clean) {
            list.push(clean);
        }
    }
    list
}

/// FNV-1a 32-bit of UTF-8 bytes masked to 31 bits (`& 0x7fffffff`), matching BaoCode Mobile.
pub(crate) fn push_notification_id_of(key: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &byte in key.as_bytes() {
        hash = (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193);
    }
    hash & 0x7fff_ffff
}

fn mask_push_token(token: &str) -> String {
    let prefix: String = token.chars().take(8).collect();
    if token.chars().count() > 8 {
        format!("{prefix}...")
    } else {
        prefix
    }
}

fn summarize_response_body(body: &str, max_chars: usize) -> String {
    let compact: String = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return "<empty>".to_owned();
    }
    let mut out: String = compact.chars().take(max_chars).collect();
    if compact.chars().count() > max_chars {
        out.push_str("...");
    }
    out
}

async fn bind_iroh_endpoint(
    identity: &DesktopIdentity,
    relays: &[String],
    port: u16,
) -> Result<Endpoint> {
    let relay_map: RelayMap = relays
        .iter()
        .filter_map(|u| u.parse::<RelayUrl>().ok())
        .collect();
    let relay_mode = if relay_map.is_empty() {
        RelayMode::Disabled
    } else {
        RelayMode::Custom(relay_map)
    };
    let idle = IdleTimeout::try_from(Duration::from_millis(20_000))
        .context("Invalid QUIC idle timeout")?;
    let transport = QuicTransportConfig::builder()
        .keep_alive_interval(Duration::from_millis(5_000))
        .max_idle_timeout(Some(idle))
        .build();
    let mut net_report = NetReportConfig::default();
    net_report.captive_portal_check = false;

    let mut builder = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::from_bytes(&identity.secret_seed))
        .alpns(vec![LINK_ALPN.to_vec()])
        .relay_mode(relay_mode)
        .net_report_config(net_report)
        .transport_config(transport);

    if port != 0 {
        builder = builder
            .bind_addr(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port))
            .context("Invalid IPv4 bind address")?
            .bind_addr_with_opts(
                SocketAddrV6::new(Ipv6Addr::UNSPECIFIED, port, 0, 0),
                BindOpts::default().set_is_required(false),
            )
            .context("Invalid IPv6 bind address")?;
    }

    builder
        .bind()
        .await
        .context("Failed to bind iroh QUIC endpoint")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct MockBackend {
        sent_count: AtomicUsize,
        approved_count: AtomicUsize,
        undo_count: AtomicUsize,
    }

    impl MobileHostBackend for MockBackend {
        fn list_projects(&self) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostProjectRecord>>> {
            Box::pin(async {
                Ok(vec![bridge::HostProjectRecord {
                    host: "local".into(),
                    host_label: "本机".into(),
                    path: "/Users/dev/demo".into(),
                    name: "demo".into(),
                    pinned: true,
                }])
            })
        }

        fn list_conversations(
            &self,
        ) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostConversationRecord>>> {
            Box::pin(async {
                Ok(vec![bridge::HostConversationRecord {
                    host: "local".into(),
                    host_label: "本机".into(),
                    project_path: "/Users/dev/demo".into(),
                    summary: crate::chat::ConversationSummary {
                        cascade_id: "c-1".into(),
                        title: "测试对话".into(),
                        step_count: 2,
                        status: "idle".into(),
                        created_at: Some("2026-12-20T00:00:00Z".into()),
                        updated_at: Some("2026-12-20T01:00:00Z".into()),
                        workspace_uris: vec![],
                        workspace_paths: vec!["/Users/dev/demo".into()],
                        project_id: None,
                        archived: false,
                        pinned: false,
                        swarm: None,
                    },
                }])
            })
        }

        fn list_models(&self, _host: String) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::Model>>> {
            Box::pin(async {
                Ok(vec![crate::chat::Model {
                    id: "MODEL_CLAUDE_4_5_SONNET".into(),
                    label: "Claude Sonnet 4.5".into(),
                }])
            })
        }

        fn get_defaults(&self) -> bridge::BoxFuture<'_, Result<bridge::HostDefaults>> {
            Box::pin(async {
                Ok(bridge::HostDefaults {
                    default_model: "MODEL_CLAUDE_4_5_SONNET".into(),
                    default_effort: "medium".into(),
                    approval_policy: "ask".into(),
                })
            })
        }

        fn get_quota(&self, _host: String) -> bridge::BoxFuture<'_, Result<crate::chat::UserQuotaSummary>> {
            Box::pin(async {
                Ok(crate::chat::UserQuotaSummary {
                    account_name: Some("Demo".into()),
                    email: Some("demo@example.com".into()),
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
                    quota_pools: vec![],
                    raw_quota_summary: None,
                })
            })
        }

        fn fetch_trajectory(
            &self,
            _host: String,
            cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::RawTrajectorySnapshot>> {
            Box::pin(async move {
                Ok(bridge::RawTrajectorySnapshot {
                    cascade_id,
                    trajectory_id: "traj-1".into(),
                    status: "idle".into(),
                    steps: vec![json!({
                        "userInput": { "items": [{ "text": "你好" }] }
                    })],
                    waiting_steps: vec![],
                    workspace_paths: vec!["/Users/dev/demo".into()],
                })
            })
        }

        fn get_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::FileDiffItem>>> {
            Box::pin(async {
                Ok(vec![crate::chat::FileDiffItem {
                    uri: "file:///Users/dev/demo/src/app.ts".into(),
                    path: "/Users/dev/demo/src/app.ts".into(),
                    original_content: "const v = 1;\n".into(),
                    modified_content: "const v = 2;\n".into(),
                    additions: 1,
                    deletions: 1,
                }])
            })
        }

        fn list_project_files(
            &self,
            _host: String,
            _project_path: String,
            _limit: usize,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, bool)>> {
            Box::pin(async { Ok((vec!["README.md".into(), "src/app.ts".into()], false)) })
        }

        fn list_project_folder(
            &self,
            _host: String,
            _project_path: String,
            rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, Vec<String>)>> {
            Box::pin(async move {
                if rel_path.is_empty() {
                    Ok((vec!["src".into()], vec!["README.md".into()]))
                } else {
                    Ok((vec![], vec!["app.ts".into()]))
                }
            })
        }

        fn read_project_file(
            &self,
            _host: String,
            _project_path: String,
            rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectFileRead>> {
            Box::pin(async move {
                if rel_path == "src/app.ts" {
                    Ok(bridge::ProjectFileRead::Text("const v = 2;\n".into()))
                } else {
                    Ok(bridge::ProjectFileRead::Text("# Demo\n".into()))
                }
            })
        }

        fn read_project_image(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
            _max_bytes: usize,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectImageRead>> {
            Box::pin(async {
                Ok(bridge::ProjectImageRead::Data {
                    mime: "image/png".into(),
                    bytes: vec![137, 80, 78, 71],
                })
            })
        }

        fn undo_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
            _paths: Option<Vec<String>>,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            self.undo_count.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }

        fn start_conversation(
            &self,
            _host: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<String>> {
            Box::pin(async { Ok("c-new".into()) })
        }

        fn dispatch_message(
            &self,
            _host: String,
            _cascade_id: String,
            _model: String,
            _text: String,
            _opts: crate::chat_ops::SendOptions,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            self.sent_count.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }

        fn cancel_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn respond_approval(
            &self,
            _host: String,
            _cascade_id: String,
            _response: crate::chat::ApprovalResponse,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            self.approved_count.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }

        fn update_conversation(
            &self,
            _host: String,
            _cascade_id: String,
            _input: crate::chat::UpdateConversationInput,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn delete_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn end_to_end_iroh_pairing_state_open_and_send() {
        let dir = std::env::temp_dir().join(format!("anticode-mlink-test-{}", uuid::Uuid::new_v4()));
        let mgr = MobileLinkManager::new(dir.clone());
        let backend = Arc::new(MockBackend {
            sent_count: AtomicUsize::new(0),
            approved_count: AtomicUsize::new(0),
            undo_count: AtomicUsize::new(0),
        });
        mgr.attach_backend(backend.clone(), None).await;

        // Enable direct-only mode on ephemeral port so test runs 100% locally with no network.
        let cfg = MobileLinkConfig {
            enabled: true,
            relay_mode: MobileRelayMode::Direct,
            direct_port: 47_291,
            ..Default::default()
        };
        let _ = mgr.update_config(cfg).await.unwrap();

        let status = mgr.start_pairing().await.unwrap();
        let offer = status.offer.expect("pairing offer should exist");
        let encoded = offer.uri.strip_prefix("baocode://pair?d=").unwrap();
        let payload: Value = serde_json::from_slice(&decode_b64url(encoded).unwrap()).unwrap();
        let token = payload["t"].as_str().unwrap().to_owned();

        // Get actual desktop endpoint address for local dial
        let desktop_addr = {
            let inner = mgr.inner.lock().await;
            inner.transport.as_ref().unwrap().endpoint.addr()
        };

        // Dial from a simulated BaoCode Mobile phone endpoint
        let phone_secret = SecretKey::from_bytes(&[7u8; 32]);
        let phone_ep = Endpoint::builder(presets::Minimal)
            .secret_key(phone_secret)
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let conn = phone_ep.connect(desktop_addr, LINK_ALPN).await.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();

        // 1. hello with QR token
        let hello = json!({
            "id": 1,
            "m": "hello",
            "p": { "name": "iPhone 16 Pro", "system": "iOS 18", "token": token }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&hello).unwrap())
            .await
            .unwrap();
        let r1: Value =
            serde_json::from_slice(&frame::read_frame(&mut recv).await.unwrap().unwrap()).unwrap();
        assert_eq!(r1["id"], 1);
        assert_eq!(r1["r"]["pairing"], true);

        // 2. confirm pairing
        let confirm = json!({ "id": 2, "m": "confirm", "p": {} });
        frame::write_frame(&mut send, &serde_json::to_vec(&confirm).unwrap())
            .await
            .unwrap();
        let r2: Value =
            serde_json::from_slice(&frame::read_frame(&mut recv).await.unwrap().unwrap()).unwrap();
        assert_eq!(r2["id"], 2);
        assert!(r2["r"]["device"]["name"].is_string());

        // 3. state RPC
        let st_req = json!({ "id": 3, "m": "state", "p": {} });
        frame::write_frame(&mut send, &serde_json::to_vec(&st_req).unwrap())
            .await
            .unwrap();
        let r3: Value =
            serde_json::from_slice(&frame::read_frame(&mut recv).await.unwrap().unwrap()).unwrap();
        assert_eq!(r3["id"], 3);
        assert_eq!(r3["r"]["projects"].as_array().unwrap().len(), 1);
        assert_eq!(r3["r"]["sessions"][0]["id"], "local::c-1");

        // 4. open RPC
        let open_req = json!({ "id": 4, "m": "open", "p": { "session": "local::c-1" } });
        frame::write_frame(&mut send, &serde_json::to_vec(&open_req).unwrap())
            .await
            .unwrap();
        let r4: Value =
            serde_json::from_slice(&frame::read_frame(&mut recv).await.unwrap().unwrap()).unwrap();
        assert_eq!(r4["id"], 4);
        assert_eq!(r4["r"]["items"][0]["t"], "user");
        assert_eq!(r4["r"]["choices"].as_array().unwrap().len(), 4);

        // 5. send RPC (with retry dedup id)
        let send_req = json!({
            "id": 5,
            "m": "send",
            "p": { "session": "local::c-1", "text": "继续优化", "id": "msg-dedup-1" }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&send_req).unwrap())
            .await
            .unwrap();
        let r5 = read_reply_for_id(&mut recv, 5).await;
        assert_eq!(r5["r"]["session"], "local::c-1");
        assert_eq!(backend.sent_count.load(Ordering::SeqCst), 1);

        // 5b. draft -> open -> send seamless New Chat handoff (stays on draft id)
        let draft_req = json!({
            "id": 51,
            "m": "draft",
            "p": { "project": "/Users/dev/demo" }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&draft_req).unwrap())
            .await
            .unwrap();
        let r51 = read_reply_for_id(&mut recv, 51).await;
        let draft_sid = r51["r"]["session"].as_str().unwrap().to_owned();
        assert!(draft_sid.starts_with("draft-"));

        let open_draft = json!({ "id": 52, "m": "open", "p": { "session": draft_sid } });
        frame::write_frame(&mut send, &serde_json::to_vec(&open_draft).unwrap())
            .await
            .unwrap();
        let r52 = read_reply_for_id(&mut recv, 52).await;
        assert_eq!(r52["r"]["count"], 0);

        let send_draft = json!({
            "id": 53,
            "m": "send",
            "p": { "session": draft_sid, "text": "新建对话第一条" }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&send_draft).unwrap())
            .await
            .unwrap();
        let r53 = read_reply_for_id(&mut recv, 53).await;
        assert_eq!(r53["r"]["session"], draft_sid);

        let close_draft = json!({ "id": 54, "m": "close", "p": { "session": draft_sid } });
        frame::write_frame(&mut send, &serde_json::to_vec(&close_draft).unwrap())
            .await
            .unwrap();
        let _r54 = read_reply_for_id(&mut recv, 54).await;

        // 6. files RPC on bulk stream (verifies relative changes map with native local project id)
        let (mut bulk_send, mut bulk_recv) = conn.open_bi().await.unwrap();
        let files_req = json!({
            "id": 0,
            "m": "files",
            "p": { "project": "/Users/dev/demo" }
        });
        frame::write_frame(&mut bulk_send, &serde_json::to_vec(&files_req).unwrap())
            .await
            .unwrap();
        let r_files: Value =
            serde_json::from_slice(&frame::read_frame(&mut bulk_recv).await.unwrap().unwrap())
                .unwrap();
        assert_eq!(r_files["r"]["paths"], json!(["README.md", "src/app.ts"]));
        assert_eq!(r_files["r"]["changes"]["src/app.ts"], "modified");

        // 7. folder + read (with inline diff original) + image + keep + undo
        let folder_req = json!({
            "id": 6,
            "m": "folder",
            "p": { "project": "/Users/dev/demo", "path": "" }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&folder_req).unwrap())
            .await
            .unwrap();
        let r6 = read_reply_for_id(&mut recv, 6).await;
        assert_eq!(r6["r"]["folders"], json!(["src"]));
        assert_eq!(r6["r"]["files"], json!(["README.md"]));

        let read_req = json!({
            "id": 7,
            "m": "read",
            "p": { "project": "/Users/dev/demo", "path": "src/app.ts" }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&read_req).unwrap())
            .await
            .unwrap();
        let r7 = read_reply_for_id(&mut recv, 7).await;
        assert_eq!(r7["r"]["text"], "const v = 2;\n");
        assert_eq!(r7["r"]["original"], "const v = 1;\n");

        let keep_req = json!({
            "id": 8,
            "m": "keep",
            "p": { "session": "local::c-1", "paths": ["src/app.ts"] }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&keep_req).unwrap())
            .await
            .unwrap();
        let _r8 = read_reply_for_id(&mut recv, 8).await;

        let read_after_keep = json!({
            "id": 9,
            "m": "read",
            "p": { "project": "/Users/dev/demo", "path": "src/app.ts" }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&read_after_keep).unwrap())
            .await
            .unwrap();
        let r9 = read_reply_for_id(&mut recv, 9).await;
        assert!(r9["r"].get("original").is_none());

        let undo_req = json!({
            "id": 10,
            "m": "undo",
            "p": { "session": "local::c-1", "paths": ["src/app.ts"] }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&undo_req).unwrap())
            .await
            .unwrap();
        let _r10 = read_reply_for_id(&mut recv, 10).await;
        assert_eq!(backend.undo_count.load(Ordering::SeqCst), 1);

        // Cleanup
        mgr.stop_transport().await;
        phone_ep.close().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    async fn read_reply_for_id(recv: &mut iroh::endpoint::RecvStream, expected_id: u64) -> Value {
        for _ in 0..32 {
            let bytes = frame::read_frame(recv).await.unwrap().unwrap();
            let val: Value = serde_json::from_slice(&bytes).unwrap();
            if val.get("id").and_then(Value::as_u64) == Some(expected_id) {
                return val;
            }
        }
        panic!("Did not receive reply for id {expected_id}");
    }

    struct SwarmMockBackend {
        view_calls: AtomicUsize,
        worker_step_calls: Mutex<HashMap<String, usize>>,
        stopped_refs: Mutex<Vec<String>>,
        worker_running: Mutex<bool>,
        idle_worker_step_count: Mutex<u32>,
    }

    impl MobileHostBackend for SwarmMockBackend {
        fn list_projects(&self) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostProjectRecord>>> {
            Box::pin(async {
                Ok(vec![bridge::HostProjectRecord {
                    host: "local".into(),
                    host_label: "本机".into(),
                    path: "/Users/dev/demo".into(),
                    name: "demo".into(),
                    pinned: false,
                }])
            })
        }

        fn list_conversations(
            &self,
        ) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostConversationRecord>>> {
            Box::pin(async {
                let running = *self.worker_running.lock().await;
                Ok(vec![
                    bridge::HostConversationRecord {
                        host: "local".into(),
                        host_label: "本机".into(),
                        project_path: "/Users/dev/demo".into(),
                        summary: crate::chat::ConversationSummary {
                            cascade_id: "plain-1".into(),
                            title: "普通对话".into(),
                            step_count: 1,
                            status: "idle".into(),
                            created_at: Some("2026-12-25T00:00:00Z".into()),
                            updated_at: Some("2026-12-25T00:01:00Z".into()),
                            workspace_uris: vec![],
                            workspace_paths: vec!["/Users/dev/demo".into()],
                            project_id: None,
                            archived: false,
                            pinned: false,
                            swarm: None,
                        },
                    },
                    bridge::HostConversationRecord {
                        host: "local".into(),
                        host_label: "本机".into(),
                        project_path: "/Users/dev/demo".into(),
                        summary: crate::chat::ConversationSummary {
                            cascade_id: "swarm-1".into(),
                            title: "Swarm 会话".into(),
                            step_count: 3,
                            status: if running { "background" } else { "idle" }.into(),
                            created_at: Some("2026-12-25T00:00:00Z".into()),
                            updated_at: Some("2026-12-25T00:05:00Z".into()),
                            workspace_uris: vec![],
                            workspace_paths: vec!["/Users/dev/demo".into()],
                            project_id: None,
                            archived: false,
                            pinned: false,
                            swarm: Some(crate::chat::SwarmSummaryBadge {
                                state: if running { "working" } else { "finished" }.into(),
                                working_count: usize::from(running),
                                standby_count: 0,
                                total_workers: 2,
                                title: Some("Demo Swarm".into()),
                            }),
                        },
                    },
                ])
            })
        }

        fn list_models(&self, _host: String) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::Model>>> {
            Box::pin(async {
                Ok(vec![crate::chat::Model {
                    id: "MODEL_CLAUDE_4_5_SONNET".into(),
                    label: "Claude Sonnet 4.5".into(),
                }])
            })
        }

        fn get_defaults(&self) -> bridge::BoxFuture<'_, Result<bridge::HostDefaults>> {
            Box::pin(async {
                Ok(bridge::HostDefaults {
                    default_model: "MODEL_CLAUDE_4_5_SONNET".into(),
                    default_effort: "medium".into(),
                    approval_policy: "ask".into(),
                })
            })
        }

        fn get_quota(&self, _host: String) -> bridge::BoxFuture<'_, Result<crate::chat::UserQuotaSummary>> {
            Box::pin(async {
                Ok(crate::chat::UserQuotaSummary {
                    account_name: Some("Demo".into()),
                    email: Some("demo@example.com".into()),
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
                    quota_pools: vec![],
                    raw_quota_summary: None,
                })
            })
        }

        fn fetch_trajectory(
            &self,
            _host: String,
            cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::RawTrajectorySnapshot>> {
            Box::pin(async move {
                if cascade_id == "plain-1" {
                    return Ok(bridge::RawTrajectorySnapshot {
                        cascade_id,
                        trajectory_id: "t-plain".into(),
                        status: "idle".into(),
                        steps: vec![json!({
                            "userInput": { "items": [{ "text": "普通提问" }] }
                        })],
                        waiting_steps: vec![],
                        workspace_paths: vec!["/Users/dev/demo".into()],
                    });
                }
                Ok(bridge::RawTrajectorySnapshot {
                    cascade_id,
                    trajectory_id: "t-swarm".into(),
                    // Coordinator itself is idle (e.g. sleeping in swarm_wait), while a worker runs!
                    status: "idle".into(),
                    steps: vec![
                        json!({
                            "userInput": {
                                "items": [
                                    { "slashCommand": { "name": "swarm" } },
                                    { "text": "启动协作" }
                                ]
                            }
                        }),
                        json!({
                            "plannerResponse": {
                                "toolCalls": [{
                                    "name": "swarm",
                                    "argumentsJson": json!({
                                        "action": "add",
                                        "name": "worker-1",
                                        "brief": "Run tests"
                                    }).to_string()
                                }]
                            }
                        }),
                        json!({
                            "status": "CORTEX_STEP_STATUS_DONE",
                            "generic": {
                                "result": json!({
                                    "status": "added",
                                    "name": "worker-1",
                                    "conversation_id": "11111111-2222-3333-4444-555555555555",
                                    "open_board": "[Open](sidecar://swarm/swarm_board/?auto_open=false)"
                                }).to_string()
                            }
                        }),
                    ],
                    waiting_steps: vec![],
                    workspace_paths: vec!["/Users/dev/demo".into()],
                })
            })
        }

        fn get_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::FileDiffItem>>> {
            Box::pin(async { Ok(vec![]) })
        }

        fn list_project_files(
            &self,
            _host: String,
            _project_path: String,
            _limit: usize,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, bool)>> {
            Box::pin(async { Ok((vec![], false)) })
        }

        fn list_project_folder(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, Vec<String>)>> {
            Box::pin(async { Ok((vec![], vec![])) })
        }

        fn read_project_file(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectFileRead>> {
            Box::pin(async { Ok(bridge::ProjectFileRead::Text(String::new())) })
        }

        fn read_project_image(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
            _max_bytes: usize,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectImageRead>> {
            Box::pin(async { Ok(bridge::ProjectImageRead::TooLarge(0)) })
        }

        fn undo_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
            _paths: Option<Vec<String>>,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn start_conversation(
            &self,
            _host: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<String>> {
            Box::pin(async { Ok("new-c".into()) })
        }

        fn dispatch_message(
            &self,
            _host: String,
            _cascade_id: String,
            _model: String,
            _text: String,
            _opts: crate::chat_ops::SendOptions,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn cancel_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn respond_approval(
            &self,
            _host: String,
            _cascade_id: String,
            _response: crate::chat::ApprovalResponse,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn update_conversation(
            &self,
            _host: String,
            _cascade_id: String,
            _input: crate::chat::UpdateConversationInput,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn delete_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn fetch_swarm_view(
            &self,
            _host: String,
            cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<Option<bridge::MobileSwarmView>>> {
            Box::pin(async move {
                self.view_calls.fetch_add(1, Ordering::SeqCst);
                if cascade_id != "swarm-1" {
                    return Ok(None);
                }
                let running = *self.worker_running.lock().await;
                let helper_steps = *self.idle_worker_step_count.lock().await;
                Ok(Some(bridge::MobileSwarmView {
                    snapshot: crate::swarm::MobileSwarmSnapshot {
                        title: Some("Demo Swarm".into()),
                        members: vec![
                            crate::swarm::MobileSwarmMember {
                                id: "swarm-1".into(),
                                name: "coordinator".into(),
                                is_coordinator: true,
                                status: crate::swarm::MobileSwarmStatus::Idle,
                                model: None,
                                brief: None,
                                step_count: Some(3),
                                started_at: None,
                                updated_at: None,
                                last_post_seq: None,
                                last_post_preview: None,
                            },
                            crate::swarm::MobileSwarmMember {
                                id: "11111111-2222-3333-4444-555555555555".into(),
                                name: "worker-1".into(),
                                is_coordinator: false,
                                status: if running {
                                    crate::swarm::MobileSwarmStatus::Running
                                } else {
                                    crate::swarm::MobileSwarmStatus::Idle
                                },
                                model: Some("Claude Sonnet 4.5".into()),
                                brief: Some("Run tests".into()),
                                step_count: Some(2),
                                started_at: Some("2026-12-25T00:01:00Z".into()),
                                updated_at: Some("2026-12-25T00:02:00Z".into()),
                                last_post_seq: Some(2),
                                last_post_preview: Some("Running cargo test".into()),
                            },
                            crate::swarm::MobileSwarmMember {
                                id: "22222222-3333-4444-5555-666666666666".into(),
                                name: "helper-a".into(),
                                is_coordinator: false,
                                status: crate::swarm::MobileSwarmStatus::Idle,
                                model: Some("Gemini 3.1 Pro".into()),
                                brief: Some("Audit edge cases".into()),
                                step_count: Some(helper_steps),
                                started_at: Some("2026-12-25T00:01:10Z".into()),
                                updated_at: Some("2026-12-25T00:01:50Z".into()),
                                last_post_seq: Some(3),
                                last_post_preview: Some("@coordinator [done] Audited".into()),
                            },
                        ],
                        messages: vec![
                            crate::swarm::MobileSwarmMessage {
                                seq: 1,
                                agent: "coordinator".into(),
                                text: "@worker-1 Run tests".into(),
                                time: Some("2026-12-25T00:01:00Z".into()),
                                is_brief: true,
                                mentions: vec!["worker-1".into()],
                                is_all: false,
                            },
                            crate::swarm::MobileSwarmMessage {
                                seq: 2,
                                agent: "worker-1".into(),
                                text: "Running cargo test".into(),
                                time: Some("2026-12-25T00:01:30Z".into()),
                                is_brief: false,
                                mentions: vec![],
                                is_all: false,
                            },
                            crate::swarm::MobileSwarmMessage {
                                seq: 3,
                                agent: "helper-a".into(),
                                text: "@coordinator [done] Audited".into(),
                                time: Some("2026-12-25T00:01:50Z".into()),
                                is_brief: false,
                                mentions: vec!["coordinator".into()],
                                is_all: false,
                            },
                        ],
                    },
                    worker_steps: HashMap::new(),
                }))
            })
        }

        fn fetch_swarm_worker_steps(
            &self,
            _host: String,
            _cascade_id: String,
            member_id: String,
        ) -> bridge::BoxFuture<'_, Result<Vec<Value>>> {
            Box::pin(async move {
                *self
                    .worker_step_calls
                    .lock()
                    .await
                    .entry(member_id.clone())
                    .or_insert(0) += 1;
                Ok(vec![json!({
                    "status": "CORTEX_STEP_STATUS_DONE",
                    "runCommand": {
                        "commandLine": format!("echo {member_id}"),
                        "combinedOutput": { "full": "ok" }
                    }
                })])
            })
        }

        fn stop_swarm_member(
            &self,
            _host: String,
            _cascade_id: String,
            member_ref: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async move {
                if member_ref != "worker-1" && member_ref != "helper-a" {
                    anyhow::bail!("Swarm member '{}' not found.", member_ref);
                }
                self.stopped_refs.lock().await.push(member_ref.clone());
                if member_ref == "worker-1" {
                    *self.worker_running.lock().await = false;
                }
                Ok(())
            })
        }
    }

    #[tokio::test]
    async fn end_to_end_mobile_swarm_projection_cache_and_stop_task() {
        let dir = std::env::temp_dir().join(format!(
            "anticode-mlink-swarm-test-{}",
            uuid::Uuid::new_v4()
        ));
        let mgr = MobileLinkManager::new(dir.clone());
        let backend = Arc::new(SwarmMockBackend {
            view_calls: AtomicUsize::new(0),
            worker_step_calls: Mutex::new(HashMap::new()),
            stopped_refs: Mutex::new(Vec::new()),
            worker_running: Mutex::new(true),
            idle_worker_step_count: Mutex::new(5),
        });
        mgr.attach_backend(backend.clone(), None).await;

        let cfg = MobileLinkConfig {
            enabled: true,
            relay_mode: MobileRelayMode::Direct,
            direct_port: 47_295,
            ..Default::default()
        };
        let _ = mgr.update_config(cfg).await.unwrap();
        let status = mgr.start_pairing().await.unwrap();
        let offer = status.offer.unwrap();
        let encoded = offer.uri.strip_prefix("baocode://pair?d=").unwrap();
        let payload: Value = serde_json::from_slice(&decode_b64url(encoded).unwrap()).unwrap();
        let token = payload["t"].as_str().unwrap().to_owned();

        let desktop_addr = {
            let inner = mgr.inner.lock().await;
            inner.transport.as_ref().unwrap().endpoint.addr()
        };
        let phone_ep = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::from_bytes(&[9u8; 32]))
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let conn = phone_ep.connect(desktop_addr, LINK_ALPN).await.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();

        // Pair
        let hello = json!({"id": 1, "m": "hello", "p": {"name": "Phone", "system": "iOS", "token": token}});
        frame::write_frame(&mut send, &serde_json::to_vec(&hello).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 1).await;
        let confirm = json!({"id": 2, "m": "confirm", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&confirm).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 2).await;

        // 1. state RPC maps "background" Swarm session status to "running"
        let st_req = json!({"id": 3, "m": "state", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&st_req).unwrap()).await.unwrap();
        let r3 = read_reply_for_id(&mut recv, 3).await;
        let sessions = r3["r"]["sessions"].as_array().unwrap();
        let swarm_summary = sessions.iter().find(|s| s["id"] == "local::swarm-1").unwrap();
        assert_eq!(swarm_summary["status"], "running");

        // 2. Non-Swarm session incurs ZERO swarm backend calls
        let open_plain = json!({"id": 4, "m": "open", "p": {"session": "local::plain-1"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&open_plain).unwrap()).await.unwrap();
        let r4 = read_reply_for_id(&mut recv, 4).await;
        assert_eq!(r4["r"]["live"], false);
        assert!(r4["r"].get("tasks").is_none());
        assert_eq!(backend.view_calls.load(Ordering::SeqCst), 0);
        assert!(backend.worker_step_calls.lock().await.is_empty());

        // 3. Open Swarm session: live=true despite idle coordinator, tasks[], AgentItem + helper + AgentMessageCard
        let open_swarm = json!({"id": 5, "m": "open", "p": {"session": "local::swarm-1"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&open_swarm).unwrap()).await.unwrap();
        let r5 = read_reply_for_id(&mut recv, 5).await;
        assert_eq!(r5["r"]["live"], true);
        let tasks = r5["r"]["tasks"].as_array().expect("running worker should populate tasks");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["id"], "swarm-worker:worker-1");
        assert_eq!(tasks[0]["toolUseId"], "swarm-worker:worker-1");
        assert_eq!(tasks[0]["stoppable"], true);

        let items = r5["r"]["items"].as_array().unwrap();
        assert_eq!(items[0]["text"], "/swarm 启动协作");
        assert!(items.iter().any(|i| {
            i["t"] == "agent"
                && i["id"] == "swarm-worker:worker-1"
                && i["status"] == "running"
                && !i["children"].as_array().unwrap().is_empty()
        }));
        assert!(items.iter().any(|i| {
            i["t"] == "agent"
                && i["id"] == "swarm-worker:helper-a"
                && i["status"] == "succeeded"
                && i["result"] == "@coordinator [done] Audited"
        }));
        assert!(items.iter().any(|i| {
            i["t"] == "user"
                && i["agent"] == "@helper-a"
                && i["text"] == "@coordinator [done] Audited"
                && i.get("agentSession").is_none()
        }));

        let helper_id = "22222222-3333-4444-5555-666666666666";
        let worker_id = "11111111-2222-3333-4444-555555555555";
        assert_eq!(backend.worker_step_calls.lock().await.get(helper_id).copied(), Some(1));
        assert_eq!(backend.worker_step_calls.lock().await.get(worker_id).copied(), Some(1));

        // 4. Wait for one active poll (~650ms) and confirm Idle helper-a hit cache while Running worker-1 refreshed
        tokio::time::sleep(Duration::from_millis(750)).await;
        assert_eq!(
            backend.worker_step_calls.lock().await.get(helper_id).copied(),
            Some(1),
            "idle worker with unchanged stepCount should reuse cached children"
        );
        assert!(
            backend.worker_step_calls.lock().await.get(worker_id).copied().unwrap_or(0) >= 2,
            "running worker should refresh on active poll"
        );

        // 5. stopTask with missing member returns notFound
        let stop_missing = json!({
            "id": 6,
            "m": "stopTask",
            "p": {"session": "local::swarm-1", "agent": "swarm-worker:ghost"}
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&stop_missing).unwrap()).await.unwrap();
        let r6 = read_reply_for_id(&mut recv, 6).await;
        assert_eq!(r6["e"]["c"], "notFound");

        // 6. Bump idle worker stepCount so cache invalidates on next refresh triggered by stopTask
        *backend.idle_worker_step_count.lock().await = 7;

        // 7. stopTask strips "swarm-worker:" prefix and stops worker-1
        let stop_ok = json!({
            "id": 7,
            "m": "stopTask",
            "p": {"session": "local::swarm-1", "agent": "swarm-worker:worker-1"}
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&stop_ok).unwrap()).await.unwrap();
        let r7 = read_reply_for_id(&mut recv, 7).await;
        assert!(r7.get("e").is_none());
        assert_eq!(backend.stopped_refs.lock().await.as_slice(), &["worker-1"]);
        assert!(
            backend.worker_step_calls.lock().await.get(helper_id).copied().unwrap_or(0) >= 2,
            "changing stepCount should invalidate idle worker cache"
        );

        // 8. stopTask also accepts `task` field
        let stop_by_task = json!({
            "id": 8,
            "m": "stopTask",
            "p": {"session": "local::swarm-1", "task": "swarm-worker:helper-a"}
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&stop_by_task).unwrap()).await.unwrap();
        let r8 = read_reply_for_id(&mut recv, 8).await;
        assert!(r8.get("e").is_none());
        assert_eq!(backend.stopped_refs.lock().await.as_slice(), &["worker-1", "helper-a"]);

        // 9. After stopping the running worker, reopening shows live=false and no tasks
        let reopen = json!({"id": 9, "m": "open", "p": {"session": "local::swarm-1"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&reopen).unwrap()).await.unwrap();
        let r9 = read_reply_for_id(&mut recv, 9).await;
        assert_eq!(r9["r"]["live"], false);
        assert!(r9["r"].get("tasks").is_none());

        mgr.stop_transport().await;
        phone_ep.close().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    struct FlakyCacheBackend {
        flaky_attempts: AtomicUsize,
        nocount_attempts: AtomicUsize,
        active_fetches: AtomicUsize,
        max_concurrent_fetches: AtomicUsize,
    }

    impl MobileHostBackend for FlakyCacheBackend {
        fn list_projects(&self) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostProjectRecord>>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn list_conversations(
            &self,
        ) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostConversationRecord>>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn list_models(&self, _host: String) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::Model>>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn get_defaults(&self) -> bridge::BoxFuture<'_, Result<bridge::HostDefaults>> {
            Box::pin(async {
                Ok(bridge::HostDefaults {
                    default_model: String::new(),
                    default_effort: "medium".into(),
                    approval_policy: "ask".into(),
                })
            })
        }
        fn get_quota(&self, _host: String) -> bridge::BoxFuture<'_, Result<crate::chat::UserQuotaSummary>> {
            Box::pin(async { anyhow::bail!("no quota") })
        }
        fn fetch_trajectory(
            &self,
            _host: String,
            cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::RawTrajectorySnapshot>> {
            Box::pin(async move {
                Ok(bridge::RawTrajectorySnapshot {
                    cascade_id,
                    trajectory_id: "t-flaky".into(),
                    status: "idle".into(),
                    steps: vec![json!({
                        "userInput": { "items": [{ "text": "/swarm test cache" }] }
                    })],
                    waiting_steps: vec![],
                    workspace_paths: vec!["/Users/dev/demo".into()],
                })
            })
        }
        fn get_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::FileDiffItem>>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn list_project_files(
            &self,
            _host: String,
            _project_path: String,
            _limit: usize,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, bool)>> {
            Box::pin(async { Ok((vec![], false)) })
        }
        fn list_project_folder(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, Vec<String>)>> {
            Box::pin(async { Ok((vec![], vec![])) })
        }
        fn read_project_file(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectFileRead>> {
            Box::pin(async { Ok(bridge::ProjectFileRead::Text(String::new())) })
        }
        fn read_project_image(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
            _max_bytes: usize,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectImageRead>> {
            Box::pin(async { Ok(bridge::ProjectImageRead::TooLarge(0)) })
        }
        fn undo_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
            _paths: Option<Vec<String>>,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn start_conversation(
            &self,
            _host: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<String>> {
            Box::pin(async { Ok("c".into()) })
        }
        fn dispatch_message(
            &self,
            _host: String,
            _cascade_id: String,
            _model: String,
            _text: String,
            _opts: crate::chat_ops::SendOptions,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn cancel_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn respond_approval(
            &self,
            _host: String,
            _cascade_id: String,
            _response: crate::chat::ApprovalResponse,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn update_conversation(
            &self,
            _host: String,
            _cascade_id: String,
            _input: crate::chat::UpdateConversationInput,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn delete_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn fetch_swarm_view(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<Option<bridge::MobileSwarmView>>> {
            Box::pin(async {
                let mut members = vec![
                    crate::swarm::MobileSwarmMember {
                        id: "swarm-flaky".into(),
                        name: "coordinator".into(),
                        is_coordinator: true,
                        status: crate::swarm::MobileSwarmStatus::Idle,
                        model: None,
                        brief: None,
                        step_count: Some(1),
                        started_at: None,
                        updated_at: None,
                        last_post_seq: None,
                        last_post_preview: None,
                    },
                    crate::swarm::MobileSwarmMember {
                        id: "11111111-1111-1111-1111-111111111111".into(),
                        name: "flaky-worker".into(),
                        is_coordinator: false,
                        status: crate::swarm::MobileSwarmStatus::Idle,
                        model: None,
                        brief: Some("Flaky".into()),
                        step_count: Some(4),
                        started_at: None,
                        updated_at: None,
                        last_post_seq: None,
                        last_post_preview: None,
                    },
                    crate::swarm::MobileSwarmMember {
                        id: "22222222-2222-2222-2222-222222222222".into(),
                        name: "nocount-worker".into(),
                        is_coordinator: false,
                        status: crate::swarm::MobileSwarmStatus::Idle,
                        model: None,
                        brief: Some("No step count".into()),
                        step_count: None,
                        started_at: None,
                        updated_at: None,
                        last_post_seq: None,
                        last_post_preview: None,
                    },
                ];
                // Add 8 extra idle workers to exercise bounded Semaphore concurrency (cap = 6)
                for i in 1..=8u8 {
                    members.push(crate::swarm::MobileSwarmMember {
                        id: format!("33333333-3333-3333-3333-33333333330{i}"),
                        name: format!("batch-{i}"),
                        is_coordinator: false,
                        status: crate::swarm::MobileSwarmStatus::Idle,
                        model: None,
                        brief: None,
                        step_count: Some(2),
                        started_at: None,
                        updated_at: None,
                        last_post_seq: None,
                        last_post_preview: None,
                    });
                }
                Ok(Some(bridge::MobileSwarmView {
                    snapshot: crate::swarm::MobileSwarmSnapshot {
                        title: Some("Flaky Swarm".into()),
                        members,
                        messages: vec![],
                    },
                    worker_steps: HashMap::new(),
                }))
            })
        }

        fn fetch_swarm_worker_steps(
            &self,
            _host: String,
            _cascade_id: String,
            member_id: String,
        ) -> bridge::BoxFuture<'_, Result<Vec<Value>>> {
            Box::pin(async move {
                let cur = self.active_fetches.fetch_add(1, Ordering::SeqCst) + 1;
                self.max_concurrent_fetches.fetch_max(cur, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(25)).await;
                self.active_fetches.fetch_sub(1, Ordering::SeqCst);

                if member_id == "11111111-1111-1111-1111-111111111111" {
                    let n = self.flaky_attempts.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        anyhow::bail!("transient RPC failure");
                    }
                    return Ok(vec![json!({
                        "status": "CORTEX_STEP_STATUS_DONE",
                        "runCommand": { "commandLine": "cargo check", "combinedOutput": { "full": "ok" } }
                    })]);
                }
                if member_id == "22222222-2222-2222-2222-222222222222" {
                    self.nocount_attempts.fetch_add(1, Ordering::SeqCst);
                }
                Ok(vec![json!({
                    "status": "CORTEX_STEP_STATUS_DONE",
                    "runCommand": { "commandLine": "echo ok", "combinedOutput": { "full": "ok" } }
                })])
            })
        }
    }

    #[tokio::test]
    async fn swarm_worker_fetch_bounds_concurrency_and_never_poisons_cache_on_error() {
        let dir = std::env::temp_dir().join(format!(
            "anticode-mlink-flaky-test-{}",
            uuid::Uuid::new_v4()
        ));
        let mgr = MobileLinkManager::new(dir.clone());
        let backend = Arc::new(FlakyCacheBackend {
            flaky_attempts: AtomicUsize::new(0),
            nocount_attempts: AtomicUsize::new(0),
            active_fetches: AtomicUsize::new(0),
            max_concurrent_fetches: AtomicUsize::new(0),
        });
        mgr.attach_backend(backend.clone(), None).await;

        let cfg = MobileLinkConfig {
            enabled: true,
            relay_mode: MobileRelayMode::Direct,
            direct_port: 47_297,
            ..Default::default()
        };
        let _ = mgr.update_config(cfg).await.unwrap();
        let status = mgr.start_pairing().await.unwrap();
        let offer = status.offer.unwrap();
        let encoded = offer.uri.strip_prefix("baocode://pair?d=").unwrap();
        let payload: Value = serde_json::from_slice(&decode_b64url(encoded).unwrap()).unwrap();
        let token = payload["t"].as_str().unwrap().to_owned();

        let desktop_addr = {
            let inner = mgr.inner.lock().await;
            inner.transport.as_ref().unwrap().endpoint.addr()
        };
        let phone_ep = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::from_bytes(&[11u8; 32]))
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let conn = phone_ep.connect(desktop_addr, LINK_ALPN).await.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();

        let hello = json!({"id": 1, "m": "hello", "p": {"name": "Phone", "system": "iOS", "token": token}});
        frame::write_frame(&mut send, &serde_json::to_vec(&hello).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 1).await;
        let confirm = json!({"id": 2, "m": "confirm", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&confirm).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 2).await;

        // 1. Open triggers 10 worker step fetches; concurrency must stay <= 6; flaky-worker fails once
        let open_req = json!({"id": 3, "m": "open", "p": {"session": "local::swarm-flaky"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&open_req).unwrap()).await.unwrap();
        let r3 = read_reply_for_id(&mut recv, 3).await;
        assert!(
            backend.max_concurrent_fetches.load(Ordering::SeqCst) <= 6,
            "worker fetch concurrency should be bounded by semaphore (<= 6)"
        );
        let flaky_card_initial = r3["r"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == "swarm-worker:flaky-worker")
            .unwrap();
        assert!(flaky_card_initial.get("children").is_none());
        assert_eq!(backend.flaky_attempts.load(Ordering::SeqCst), 1);
        assert_eq!(backend.nocount_attempts.load(Ordering::SeqCst), 1);

        // 2. Trigger refresh via `quota` RPC: flaky-worker must retry (was NOT poisoned) and succeed
        let quota_1 = json!({"id": 4, "m": "quota", "p": {"session": "local::swarm-flaky"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&quota_1).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 4).await;
        assert_eq!(backend.flaky_attempts.load(Ordering::SeqCst), 2);
        assert_eq!(backend.nocount_attempts.load(Ordering::SeqCst), 2);

        // 3. Trigger another refresh: flaky-worker now hits cache (stays at 2), while nocount-worker
        //    (step_count == None) does not false-hit cache (increments to 3).
        let quota_2 = json!({"id": 5, "m": "quota", "p": {"session": "local::swarm-flaky"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&quota_2).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 5).await;
        assert_eq!(
            backend.flaky_attempts.load(Ordering::SeqCst),
            2,
            "once flaky-worker succeeds with Some(step_count), subsequent refresh must hit cache"
        );
        assert_eq!(
            backend.nocount_attempts.load(Ordering::SeqCst),
            3,
            "worker with step_count == None must not false-hit cache"
        );

        mgr.stop_transport().await;
        phone_ep.close().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    struct EarlierRaceBackend {
        fetch_count: AtomicUsize,
        refresh_entered: Arc<tokio::sync::Notify>,
        refresh_release: Arc<tokio::sync::Notify>,
        step_total: AtomicUsize,
    }

    impl MobileHostBackend for EarlierRaceBackend {
        fn list_projects(&self) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostProjectRecord>>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn list_conversations(
            &self,
        ) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostConversationRecord>>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn list_models(&self, _host: String) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::Model>>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn get_defaults(&self) -> bridge::BoxFuture<'_, Result<bridge::HostDefaults>> {
            Box::pin(async {
                Ok(bridge::HostDefaults {
                    default_model: String::new(),
                    default_effort: "medium".into(),
                    approval_policy: "ask".into(),
                })
            })
        }
        fn get_quota(&self, _host: String) -> bridge::BoxFuture<'_, Result<crate::chat::UserQuotaSummary>> {
            Box::pin(async { anyhow::bail!("no quota") })
        }
        fn fetch_trajectory(
            &self,
            _host: String,
            cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::RawTrajectorySnapshot>> {
            Box::pin(async move {
                let call = self.fetch_count.fetch_add(1, Ordering::SeqCst);
                if call == 1 {
                    // Pause the in-flight refresh so `earlier` runs while refresh is mid-flight
                    self.refresh_entered.notify_one();
                    self.refresh_release.notified().await;
                }
                let n = self.step_total.load(Ordering::SeqCst);
                let steps: Vec<Value> = (1..=n)
                    .map(|i| json!({"userInput": {"items": [{"text": format!("msg-{i}")}]}}))
                    .collect();
                Ok(bridge::RawTrajectorySnapshot {
                    cascade_id,
                    trajectory_id: "t-race".into(),
                    status: "idle".into(),
                    steps,
                    waiting_steps: vec![],
                    workspace_paths: vec!["/Users/dev/demo".into()],
                })
            })
        }
        fn get_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::FileDiffItem>>> {
            Box::pin(async { Ok(vec![]) })
        }
        fn list_project_files(
            &self,
            _host: String,
            _project_path: String,
            _limit: usize,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, bool)>> {
            Box::pin(async { Ok((vec![], false)) })
        }
        fn list_project_folder(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, Vec<String>)>> {
            Box::pin(async { Ok((vec![], vec![])) })
        }
        fn read_project_file(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectFileRead>> {
            Box::pin(async { Ok(bridge::ProjectFileRead::Text(String::new())) })
        }
        fn read_project_image(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
            _max_bytes: usize,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectImageRead>> {
            Box::pin(async { Ok(bridge::ProjectImageRead::TooLarge(0)) })
        }
        fn undo_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
            _paths: Option<Vec<String>>,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn start_conversation(
            &self,
            _host: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<String>> {
            Box::pin(async { Ok("c".into()) })
        }
        fn dispatch_message(
            &self,
            _host: String,
            _cascade_id: String,
            _model: String,
            _text: String,
            _opts: crate::chat_ops::SendOptions,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn cancel_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn respond_approval(
            &self,
            _host: String,
            _cascade_id: String,
            _response: crate::chat::ApprovalResponse,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn update_conversation(
            &self,
            _host: String,
            _cascade_id: String,
            _input: crate::chat::UpdateConversationInput,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
        fn delete_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn earlier_window_generation_prevents_inflight_refresh_truncation() {
        let dir = std::env::temp_dir().join(format!(
            "anticode-mlink-earlier-race-{}",
            uuid::Uuid::new_v4()
        ));
        let mgr = MobileLinkManager::new(dir.clone());
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let backend = Arc::new(EarlierRaceBackend {
            fetch_count: AtomicUsize::new(0),
            refresh_entered: Arc::clone(&entered),
            refresh_release: Arc::clone(&release),
            step_total: AtomicUsize::new(15),
        });
        mgr.attach_backend(backend.clone(), None).await;

        let cfg = MobileLinkConfig {
            enabled: true,
            relay_mode: MobileRelayMode::Direct,
            direct_port: 47_299,
            ..Default::default()
        };
        let _ = mgr.update_config(cfg).await.unwrap();
        let status = mgr.start_pairing().await.unwrap();
        let offer = status.offer.unwrap();
        let encoded = offer.uri.strip_prefix("baocode://pair?d=").unwrap();
        let payload: Value = serde_json::from_slice(&decode_b64url(encoded).unwrap()).unwrap();
        let token = payload["t"].as_str().unwrap().to_owned();

        let desktop_addr = {
            let inner = mgr.inner.lock().await;
            inner.transport.as_ref().unwrap().endpoint.addr()
        };
        let phone_ep = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::from_bytes(&[13u8; 32]))
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let conn = phone_ep.connect(desktop_addr, LINK_ALPN).await.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();

        let hello = json!({"id": 1, "m": "hello", "p": {"name": "Phone", "system": "iOS", "token": token}});
        frame::write_frame(&mut send, &serde_json::to_vec(&hello).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 1).await;
        let confirm = json!({"id": 2, "m": "confirm", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&confirm).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 2).await;

        // 1. Open with window=10 -> receives last 10 items (msg-6..msg-15), earlier=true
        let open_req = json!({"id": 3, "m": "open", "p": {"session": "local::race-1", "window": 10}});
        frame::write_frame(&mut send, &serde_json::to_vec(&open_req).unwrap()).await.unwrap();
        let r3 = read_reply_for_id(&mut recv, 3).await;
        assert_eq!(r3["r"]["count"], 10);
        assert_eq!(r3["r"]["earlier"], true);

        // 2. Kick off a refresh via `quota` (which enters fetch_trajectory #1 and pauses)
        let quota_req = json!({"id": 4, "m": "quota", "p": {"session": "local::race-1"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&quota_req).unwrap()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), entered.notified())
            .await
            .expect("refresh should enter fetch_trajectory");

        // 3. While refresh #1 is in flight with stale from_index=5, load earlier (msg-1..msg-5)
        let earlier_req = json!({"id": 5, "m": "earlier", "p": {"session": "local::race-1", "count": 5}});
        frame::write_frame(&mut send, &serde_json::to_vec(&earlier_req).unwrap()).await.unwrap();
        let r5 = read_reply_for_id(&mut recv, 5).await;
        assert_eq!(r5["r"]["items"].as_array().unwrap().len(), 5);
        assert_eq!(r5["r"]["earlier"], false);

        // 4. Release stale refresh #1; it must NOT overwrite from_index or emit truncated count=10
        release.notify_one();
        let r4 = read_reply_for_id(&mut recv, 4).await;
        assert!(r4.get("e").is_none());

        // 5. Append msg-16 and trigger refresh #2: delta must preserve all 15 earlier items (start=15, count=16)
        backend.step_total.store(16, Ordering::SeqCst);
        let quota_2 = json!({"id": 6, "m": "quota", "p": {"session": "local::race-1"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&quota_2).unwrap()).await.unwrap();

        let mut saw_session_delta = None;
        let mut saw_r6 = false;
        for _ in 0..32 {
            let bytes = tokio::time::timeout(Duration::from_secs(5), frame::read_frame(&mut recv))
                .await
                .expect("timed out waiting for session delta or r6")
                .unwrap()
                .unwrap();
            let val: Value = serde_json::from_slice(&bytes).unwrap();
            if val.get("ev").and_then(Value::as_str) == Some("session") {
                saw_session_delta = Some(val["p"].clone());
            }
            if val.get("id").and_then(Value::as_u64) == Some(6) {
                saw_r6 = true;
            }
            if saw_r6 && saw_session_delta.is_some() {
                break;
            }
        }
        let delta = saw_session_delta.expect("should receive incremental session update");
        assert_eq!(delta["count"], 16, "stale refresh must never truncate loaded history");
        assert_eq!(delta["start"], 15, "handle_earlier must prepend last_visible_items for clean prefix");
        assert_eq!(delta["items"].as_array().unwrap().len(), 1);
        assert_eq!(delta["items"][0]["text"], "msg-16");

        mgr.stop_transport().await;
        phone_ep.close().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn push_notification_id_matches_baocode_fnv1a_31bit_vectors() {
        assert_eq!(push_notification_id_of(""), 0x811c_9dc5 & 0x7fff_ffff);
        assert_eq!(push_notification_id_of("a"), 0xe40c_292c & 0x7fff_ffff);
        let utf8_id = push_notification_id_of("bot:桌面/1");
        assert_eq!(utf8_id, push_notification_id_of("bot:桌面/1"));
        assert!(utf8_id <= 0x7fff_ffff);
        let payload_id = json!(push_notification_id_of("dev123/local::c-1"));
        assert!(payload_id.is_u64(), "push notification id must serialize as JSON integer");
    }

    struct MockPushServer {
        url: String,
        received: Arc<Mutex<Vec<Value>>>,
        status_code: Arc<std::sync::atomic::AtomicU16>,
        stop_tx: tokio::sync::watch::Sender<bool>,
    }

    impl MockPushServer {
        async fn start() -> Self {
            use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let received = Arc::new(Mutex::new(Vec::new()));
            let status_code = Arc::new(std::sync::atomic::AtomicU16::new(200));
            let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);

            let rec_clone = Arc::clone(&received);
            let code_clone = Arc::clone(&status_code);
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() { break; }
                        }
                        accept = listener.accept() => {
                            let Ok((mut stream, _)) = accept else { break };
                            let rec = Arc::clone(&rec_clone);
                            let code_ref = Arc::clone(&code_clone);
                            tokio::spawn(async move {
                                let mut buf = Vec::new();
                                let mut tmp = [0u8; 1024];
                                let header_end = loop {
                                    let Ok(n) = stream.read(&mut tmp).await else { return };
                                    if n == 0 { return; }
                                    buf.extend_from_slice(&tmp[..n]);
                                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                        break pos + 4;
                                    }
                                };
                                let headers_str = String::from_utf8_lossy(&buf[..header_end]);
                                let content_len: usize = headers_str
                                    .lines()
                                    .find_map(|line| {
                                        let (k, v) = line.split_once(':')?;
                                        k.eq_ignore_ascii_case("content-length")
                                            .then(|| v.trim().parse::<usize>().ok())
                                            .flatten()
                                    })
                                    .unwrap_or(0);
                                while buf.len() < header_end + content_len {
                                    let Ok(n) = stream.read(&mut tmp).await else { return };
                                    if n == 0 { break; }
                                    buf.extend_from_slice(&tmp[..n]);
                                }
                                let body_slice = &buf[header_end..(header_end + content_len).min(buf.len())];
                                if let Ok(val) = serde_json::from_slice::<Value>(body_slice) {
                                    rec.lock().await.push(val);
                                }
                                let code = code_ref.load(Ordering::SeqCst);
                                let (reason, resp_body) = match code {
                                    200 => ("OK", r#"{"ok":true}"#),
                                    410 => ("Gone", r#"{"gone":true}"#),
                                    _ => ("Internal Server Error", r#"{"error":"upstream"}"#),
                                };
                                let resp = format!(
                                    "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                                    resp_body.len()
                                );
                                let _ = stream.write_all(resp.as_bytes()).await;
                                let _ = stream.shutdown().await;
                            });
                        }
                    }
                }
            });

            Self {
                url: format!("http://{addr}/v1/push"),
                received,
                status_code,
                stop_tx,
            }
        }

        async fn wait_for_count(&self, expected: usize, timeout_ms: u64) -> Vec<Value> {
            let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
            loop {
                let snap = self.received.lock().await.clone();
                if snap.len() >= expected {
                    return snap;
                }
                if tokio::time::Instant::now() >= deadline {
                    panic!(
                        "Timed out waiting for {expected} push requests; got {} ({:?})",
                        snap.len(),
                        snap
                    );
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }

        fn stop(&self) {
            let _ = self.stop_tx.send(true);
        }
    }

    #[derive(Clone)]
    struct DynamicConvo {
        cascade_id: String,
        title: String,
        status: String,
        waiting_steps: Vec<(u32, Value)>,
    }

    struct DynamicPushBackend {
        convos: Mutex<Vec<DynamicConvo>>,
        next_new_id: Mutex<Option<String>>,
        set_idle_on_cancel: std::sync::atomic::AtomicBool,
    }

    impl DynamicPushBackend {
        fn new(initial: Vec<DynamicConvo>) -> Self {
            Self {
                convos: Mutex::new(initial),
                next_new_id: Mutex::new(Some("c-draft-1".into())),
                set_idle_on_cancel: std::sync::atomic::AtomicBool::new(false),
            }
        }

        async fn set_status(&self, cascade_id: &str, status: &str) {
            let mut list = self.convos.lock().await;
            if let Some(c) = list.iter_mut().find(|c| c.cascade_id == cascade_id) {
                c.status = status.to_owned();
            }
        }

        async fn set_waiting(&self, cascade_id: &str, status: &str, waiting: Vec<(u32, Value)>) {
            let mut list = self.convos.lock().await;
            if let Some(c) = list.iter_mut().find(|c| c.cascade_id == cascade_id) {
                c.status = status.to_owned();
                c.waiting_steps = waiting;
            }
        }

        async fn add_convo(&self, convo: DynamicConvo) {
            self.convos.lock().await.push(convo);
        }
    }

    impl MobileHostBackend for DynamicPushBackend {
        fn list_projects(&self) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostProjectRecord>>> {
            Box::pin(async {
                Ok(vec![bridge::HostProjectRecord {
                    host: "local".into(),
                    host_label: "本机".into(),
                    path: "/Users/dev/demo".into(),
                    name: "demo".into(),
                    pinned: false,
                }])
            })
        }

        fn list_conversations(
            &self,
        ) -> bridge::BoxFuture<'_, Result<Vec<bridge::HostConversationRecord>>> {
            Box::pin(async {
                let list = self.convos.lock().await.clone();
                Ok(list
                    .into_iter()
                    .map(|c| bridge::HostConversationRecord {
                        host: "local".into(),
                        host_label: "本机".into(),
                        project_path: "/Users/dev/demo".into(),
                        summary: crate::chat::ConversationSummary {
                            cascade_id: c.cascade_id,
                            title: c.title,
                            step_count: 2,
                            status: c.status,
                            created_at: Some("2026-12-25T00:00:00Z".into()),
                            updated_at: Some("2026-12-25T00:01:00Z".into()),
                            workspace_uris: vec![],
                            workspace_paths: vec!["/Users/dev/demo".into()],
                            project_id: None,
                            archived: false,
                            pinned: false,
                            swarm: None,
                        },
                    })
                    .collect())
            })
        }

        fn list_models(&self, _host: String) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::Model>>> {
            Box::pin(async {
                Ok(vec![crate::chat::Model {
                    id: "MODEL_CLAUDE_4_5_SONNET".into(),
                    label: "Claude Sonnet 4.5".into(),
                }])
            })
        }

        fn get_defaults(&self) -> bridge::BoxFuture<'_, Result<bridge::HostDefaults>> {
            Box::pin(async {
                Ok(bridge::HostDefaults {
                    default_model: "MODEL_CLAUDE_4_5_SONNET".into(),
                    default_effort: "medium".into(),
                    approval_policy: "ask".into(),
                })
            })
        }

        fn get_quota(&self, _host: String) -> bridge::BoxFuture<'_, Result<crate::chat::UserQuotaSummary>> {
            Box::pin(async { anyhow::bail!("no quota") })
        }

        fn fetch_trajectory(
            &self,
            _host: String,
            cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::RawTrajectorySnapshot>> {
            Box::pin(async move {
                let list = self.convos.lock().await;
                let convo = list.iter().find(|c| c.cascade_id == cascade_id);
                let (status, waiting_steps) = match convo {
                    Some(c) => (c.status.clone(), c.waiting_steps.clone()),
                    None => ("idle".to_owned(), vec![]),
                };
                Ok(bridge::RawTrajectorySnapshot {
                    cascade_id,
                    trajectory_id: "traj-dyn".into(),
                    status,
                    steps: vec![json!({
                        "userInput": { "items": [{ "text": "hello" }] }
                    })],
                    waiting_steps,
                    workspace_paths: vec!["/Users/dev/demo".into()],
                })
            })
        }

        fn get_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<Vec<crate::chat::FileDiffItem>>> {
            Box::pin(async { Ok(vec![]) })
        }

        fn list_project_files(
            &self,
            _host: String,
            _project_path: String,
            _limit: usize,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, bool)>> {
            Box::pin(async { Ok((vec![], false)) })
        }

        fn list_project_folder(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<(Vec<String>, Vec<String>)>> {
            Box::pin(async { Ok((vec![], vec![])) })
        }

        fn read_project_file(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectFileRead>> {
            Box::pin(async { Ok(bridge::ProjectFileRead::Text(String::new())) })
        }

        fn read_project_image(
            &self,
            _host: String,
            _project_path: String,
            _rel_path: String,
            _max_bytes: usize,
        ) -> bridge::BoxFuture<'_, Result<bridge::ProjectImageRead>> {
            Box::pin(async { Ok(bridge::ProjectImageRead::TooLarge(0)) })
        }

        fn undo_diffs(
            &self,
            _host: String,
            _cascade_id: String,
            _project_path: String,
            _paths: Option<Vec<String>>,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn start_conversation(
            &self,
            _host: String,
            _project_path: String,
        ) -> bridge::BoxFuture<'_, Result<String>> {
            Box::pin(async {
                let cid = self
                    .next_new_id
                    .lock()
                    .await
                    .take()
                    .unwrap_or_else(|| "c-draft-extra".to_owned());
                self.convos.lock().await.push(DynamicConvo {
                    cascade_id: cid.clone(),
                    title: "草稿新建会话".into(),
                    status: "running".into(),
                    waiting_steps: vec![],
                });
                Ok(cid)
            })
        }

        fn dispatch_message(
            &self,
            _host: String,
            _cascade_id: String,
            _model: String,
            _text: String,
            _opts: crate::chat_ops::SendOptions,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn cancel_conversation(
            &self,
            _host: String,
            cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async move {
                let next_status = if self.set_idle_on_cancel.load(Ordering::SeqCst) {
                    "idle"
                } else {
                    "canceled"
                };
                self.set_status(&cascade_id, next_status).await;
                Ok(())
            })
        }

        fn respond_approval(
            &self,
            _host: String,
            _cascade_id: String,
            _response: crate::chat::ApprovalResponse,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn update_conversation(
            &self,
            _host: String,
            _cascade_id: String,
            _input: crate::chat::UpdateConversationInput,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }

        fn delete_conversation(
            &self,
            _host: String,
            _cascade_id: String,
        ) -> bridge::BoxFuture<'_, Result<()>> {
            Box::pin(async { Ok(()) })
        }
    }

    async fn read_event_named(
        recv: &mut iroh::endpoint::RecvStream,
        expected_ev: &str,
        timeout_ms: u64,
    ) -> Value {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                panic!("Timed out waiting for event '{expected_ev}'");
            }
            let bytes = tokio::time::timeout(remaining, frame::read_frame(recv))
                .await
                .unwrap_or_else(|_| panic!("Timed out waiting for event '{expected_ev}'"))
                .unwrap()
                .unwrap();
            let val: Value = serde_json::from_slice(&bytes).unwrap();
            if val.get("ev").and_then(Value::as_str) == Some(expected_ev) {
                return val["p"].clone();
            }
        }
    }

    async fn pair_test_phone(
        mgr: &Arc<MobileLinkManager>,
        direct_port: u16,
        device_name: &str,
        phone_seed: [u8; 32],
    ) -> (Endpoint, iroh::endpoint::Connection, iroh::endpoint::SendStream, iroh::endpoint::RecvStream, String) {
        let cfg = MobileLinkConfig {
            enabled: true,
            relay_mode: MobileRelayMode::Direct,
            direct_port,
            device_name: device_name.to_owned(),
            ..Default::default()
        };
        let _ = mgr.update_config(cfg).await.unwrap();
        let status = mgr.start_pairing().await.unwrap();
        let device_id = status.device_id.clone();
        let offer = status.offer.unwrap();
        let encoded = offer.uri.strip_prefix("baocode://pair?d=").unwrap();
        let payload: Value = serde_json::from_slice(&decode_b64url(encoded).unwrap()).unwrap();
        let token = payload["t"].as_str().unwrap().to_owned();

        let desktop_addr = {
            let inner = mgr.inner.lock().await;
            inner.transport.as_ref().unwrap().endpoint.addr()
        };
        let phone_ep = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::from_bytes(&phone_seed))
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let conn = phone_ep.connect(desktop_addr, LINK_ALPN).await.unwrap();
        let (mut send, mut recv) = conn.open_bi().await.unwrap();

        let hello = json!({"id": 1, "m": "hello", "p": {"name": "iPhone", "system": "iOS 18", "token": token}});
        frame::write_frame(&mut send, &serde_json::to_vec(&hello).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 1).await;
        let confirm = json!({"id": 2, "m": "confirm", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&confirm).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 2).await;

        (phone_ep, conn, send, recv, device_id)
    }

    #[tokio::test]
    async fn mock_http_push_protocol_draft_key_and_410_token_cleanup() {
        let dir = std::env::temp_dir().join(format!(
            "anticode-mlink-push-http-{}",
            uuid::Uuid::new_v4()
        ));
        let server = MockPushServer::start().await;
        let mgr = MobileLinkManager::new(dir.clone());
        mgr.set_push_endpoint(server.url.clone()).await;
        mgr.set_push_watch_interval(Duration::from_millis(60)).await;

        let backend = Arc::new(DynamicPushBackend::new(vec![DynamicConvo {
            cascade_id: "c-1".into(),
            title: "测试推送会话".into(),
            status: "idle".into(),
            waiting_steps: vec![],
        }]));
        mgr.attach_backend(backend.clone(), None).await;

        let phone_seed = [21u8; 32];
        let (phone_ep, conn, mut send, mut recv, device_id) =
            pair_test_phone(&mgr, 47_301, "PushMac", phone_seed).await;

        let apns_token = "ab".repeat(32);
        let push_req = json!({
            "id": 3,
            "m": "push",
            "p": {
                "token": apns_token,
                "needsInput": "在 {device} 上等你处理",
                "done": "在 {device} 上完成了"
            }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&push_req).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 3).await;
        tokio::time::sleep(Duration::from_millis(120)).await;

        // 1. Foreground phone (away=false) should NOT receive remote APNs push.
        backend.set_status("c-1", "running").await;
        tokio::time::sleep(Duration::from_millis(130)).await;
        backend.set_status("c-1", "idle").await;
        tokio::time::sleep(Duration::from_millis(180)).await;
        assert!(server.received.lock().await.is_empty());

        // 2. Away phone receives exact BaoCode JSON payload (u32 FNV-1a id, `{device}/{session}` key, no sandbox).
        let away_req = json!({"id": 4, "m": "away", "p": {"away": true}});
        frame::write_frame(&mut send, &serde_json::to_vec(&away_req).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 4).await;

        backend.set_status("c-1", "running").await;
        tokio::time::sleep(Duration::from_millis(130)).await;
        backend.set_status("c-1", "idle").await;
        let received = server.wait_for_count(1, 2_000).await;
        let expected_key = format!("{device_id}/local::c-1");
        assert_eq!(
            received[0],
            json!({
                "token": apns_token,
                "id": push_notification_id_of(&expected_key),
                "key": expected_key,
                "title": "测试推送会话",
                "body": "在 PushMac 上完成了",
            })
        );
        assert!(received[0].get("sandbox").is_none());
        assert!(received[0]["id"].is_u64());

        // 3. Sandbox=true + active draft mapping uses the phone's draft session id even after background disconnect.
        let push_sandbox = json!({
            "id": 5,
            "m": "push",
            "p": {
                "token": apns_token,
                "sandbox": true,
                "needsInput": "在 {device} 上等你处理",
                "done": "在 {device} 上完成了"
            }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&push_sandbox).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 5).await;

        let draft_req = json!({"id": 6, "m": "draft", "p": {"project": "/Users/dev/demo"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&draft_req).unwrap()).await.unwrap();
        let r6 = read_reply_for_id(&mut recv, 6).await;
        let draft_sid = r6["r"]["session"].as_str().unwrap().to_owned();

        let send_draft = json!({"id": 7, "m": "send", "p": {"session": draft_sid, "text": "hello draft"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&send_draft).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 7).await;

        // Simulate iOS background disconnect before turn finishes.
        conn.close(iroh::endpoint::VarInt::from_u32(0), b"bg");
        tokio::time::sleep(Duration::from_millis(150)).await;

        backend.set_status("c-draft-1", "idle").await;
        let received = server.wait_for_count(2, 2_000).await;
        let expected_draft_key = format!("{device_id}/{draft_sid}");
        assert_eq!(received[1]["key"], expected_draft_key);
        assert_eq!(received[1]["id"], push_notification_id_of(&expected_draft_key));
        assert_eq!(received[1]["sandbox"], true);

        // 4. Reconnect via rpc_hello keeps push watcher running and clears stale draft aliases.
        let desktop_addr = {
            let inner = mgr.inner.lock().await;
            inner.transport.as_ref().unwrap().endpoint.addr()
        };
        let conn2 = phone_ep.connect(desktop_addr, LINK_ALPN).await.unwrap();
        let (mut send2, mut recv2) = conn2.open_bi().await.unwrap();
        let hello2 = json!({"id": 10, "m": "hello", "p": {"name": "iPhone", "system": "iOS 18"}});
        frame::write_frame(&mut send2, &serde_json::to_vec(&hello2).unwrap()).await.unwrap();
        let r10 = read_reply_for_id(&mut recv2, 10).await;
        assert!(r10.get("e").is_none());
        assert!(
            mgr.inner.lock().await.push_stop_tx.is_some(),
            "push watcher must remain active after paired phone reconnect"
        );
        let away2 = json!({"id": 11, "m": "away", "p": {"away": true}});
        frame::write_frame(&mut send2, &serde_json::to_vec(&away2).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv2, 11).await;

        // 5. Non-410 server error (500) must NOT clear stored token.
        server.status_code.store(500, Ordering::SeqCst);
        backend.set_status("c-draft-1", "running").await;
        tokio::time::sleep(Duration::from_millis(130)).await;
        backend.set_status("c-draft-1", "idle").await;
        let received = server.wait_for_count(3, 2_000).await;
        assert_eq!(
            received[2]["key"],
            format!("{device_id}/local::c-draft-1"),
            "reconnect should switch key back to real session id"
        );
        assert!(
            mgr.status().await.unwrap().paired_phones[0].push.is_some(),
            "HTTP 500 must not erase push token"
        );

        // 6. HTTP 410 Gone clears token, persists removal, stops watcher, and suppresses future pushes.
        server.status_code.store(410, Ordering::SeqCst);
        backend.set_status("c-1", "running").await;
        tokio::time::sleep(Duration::from_millis(130)).await;
        backend.set_status("c-1", "idle").await;
        let _ = server.wait_for_count(4, 2_000).await;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let st = mgr.status().await.unwrap();
            let watcher_stopped = mgr.inner.lock().await.push_stop_tx.is_none();
            if st.paired_phones[0].push.is_none() && watcher_stopped {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("410 response did not clear push token and stop watcher");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // Subsequent transitions must send zero additional HTTP requests.
        backend.set_status("c-1", "running").await;
        tokio::time::sleep(Duration::from_millis(130)).await;
        backend.set_status("c-1", "idle").await;
        tokio::time::sleep(Duration::from_millis(180)).await;
        assert_eq!(server.received.lock().await.len(), 4);

        server.stop();
        mgr.stop_transport().await;
        phone_ep.close().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn push_watcher_handles_short_turns_needs_input_transitions_and_ignores_canceled() {
        let dir = std::env::temp_dir().join(format!(
            "anticode-mlink-push-transitions-{}",
            uuid::Uuid::new_v4()
        ));
        let server = MockPushServer::start().await;
        let mgr = MobileLinkManager::new(dir.clone());
        mgr.set_push_endpoint(server.url.clone()).await;
        mgr.set_push_watch_interval(Duration::from_millis(60)).await;

        let backend = Arc::new(DynamicPushBackend::new(vec![
            DynamicConvo {
                cascade_id: "c-short".into(),
                title: "短轮次会话".into(),
                status: "idle".into(),
                waiting_steps: vec![],
            },
            DynamicConvo {
                cascade_id: "c-cancel".into(),
                title: "取消会话".into(),
                status: "idle".into(),
                waiting_steps: vec![],
            },
        ]));
        mgr.attach_backend(backend.clone(), None).await;

        let (phone_ep, _conn, mut send, mut recv, device_id) =
            pair_test_phone(&mgr, 47_303, "WatchMac", [23u8; 32]).await;

        let push_req = json!({
            "id": 3,
            "m": "push",
            "p": {
                "token": "cd".repeat(32),
                "needsInput": "需要确认@{device}",
                "done": "已完成@{device}"
            }
        });
        frame::write_frame(&mut send, &serde_json::to_vec(&push_req).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 3).await;
        let away_req = json!({"id": 4, "m": "away", "p": {"away": true}});
        frame::write_frame(&mut send, &serde_json::to_vec(&away_req).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 4).await;
        tokio::time::sleep(Duration::from_millis(120)).await;

        // 1. Short turn (<1 poll): send returns immediately while backend stays "idle" (already finished).
        let send_short = json!({"id": 5, "m": "send", "p": {"session": "local::c-short", "text": "quick"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&send_short).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 5).await;
        let received = server.wait_for_count(1, 2_000).await;
        assert_eq!(received[0]["key"], format!("{device_id}/local::c-short"));
        assert_eq!(received[0]["body"], "已完成@WatchMac");

        // 2. Direct needsInput -> idle (skipping running poll) pushes both needsInput and done.
        backend.set_status("c-short", "waiting").await;
        let received = server.wait_for_count(2, 2_000).await;
        assert_eq!(received[1]["body"], "需要确认@WatchMac");

        backend.set_status("c-short", "idle").await;
        let received = server.wait_for_count(3, 2_000).await;
        assert_eq!(received[2]["body"], "已完成@WatchMac");

        // 3. Newly appearing conversation after seed directly in "waiting" pushes needsInput.
        backend
            .add_convo(DynamicConvo {
                cascade_id: "c-new-wait".into(),
                title: "新建审批会话".into(),
                status: "waiting".into(),
                waiting_steps: vec![],
            })
            .await;
        let received = server.wait_for_count(4, 2_000).await;
        assert_eq!(received[3]["key"], format!("{device_id}/local::c-new-wait"));
        assert_eq!(received[3]["body"], "需要确认@WatchMac");

        // 4. Canceled and error transitions must NEVER push "done".
        backend.set_status("c-cancel", "running").await;
        tokio::time::sleep(Duration::from_millis(130)).await;
        backend.set_status("c-cancel", "canceled").await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        backend.set_status("c-cancel", "idle").await;
        tokio::time::sleep(Duration::from_millis(150)).await;

        backend.set_status("c-cancel", "running").await;
        tokio::time::sleep(Duration::from_millis(130)).await;
        backend.set_status("c-cancel", "error").await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        backend.set_status("c-cancel", "idle").await;
        tokio::time::sleep(Duration::from_millis(150)).await;

        // Manual stop via mobile RPC where backend immediately reports "idle" must also suppress "done".
        backend.set_idle_on_cancel.store(true, Ordering::SeqCst);
        backend.set_status("c-cancel", "running").await;
        tokio::time::sleep(Duration::from_millis(130)).await;
        let stop_req = json!({"id": 6, "m": "stop", "p": {"session": "local::c-cancel"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&stop_req).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 6).await;
        tokio::time::sleep(Duration::from_millis(200)).await;

        assert_eq!(
            server.received.lock().await.len(),
            4,
            "canceled/error/stopped conversations must not trigger done pushes"
        );

        server.stop();
        mgr.stop_transport().await;
        phone_ep.close().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn online_phone_receives_immediate_state_on_follow_transitions_and_tracks_unread() {
        let dir = std::env::temp_dir().join(format!(
            "anticode-mlink-state-unread-{}",
            uuid::Uuid::new_v4()
        ));
        let mgr = MobileLinkManager::new(dir.clone());
        let backend = Arc::new(DynamicPushBackend::new(vec![
            DynamicConvo {
                cascade_id: "c-open".into(),
                title: "打开中的对话".into(),
                status: "running".into(),
                waiting_steps: vec![],
            },
            DynamicConvo {
                cascade_id: "c-bg".into(),
                title: "后台对话".into(),
                status: "running".into(),
                waiting_steps: vec![],
            },
            DynamicConvo {
                cascade_id: "c-canceled".into(),
                title: "取消的后台对话".into(),
                status: "running".into(),
                waiting_steps: vec![],
            },
        ]));
        mgr.attach_backend(backend.clone(), None).await;

        let (phone_ep, _conn, mut send, mut recv, _device_id) =
            pair_test_phone(&mgr, 47_305, "StateMac", [25u8; 32]).await;

        // 1. Seed initial state: all unread=false.
        let st_req = json!({"id": 3, "m": "state", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&st_req).unwrap()).await.unwrap();
        let r3 = read_reply_for_id(&mut recv, 3).await;
        for s in r3["r"]["sessions"].as_array().unwrap() {
            assert_eq!(s["unread"], false);
        }

        // 2. Open c-open (currently running -> live=true).
        let open_req = json!({"id": 4, "m": "open", "p": {"session": "local::c-open"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&open_req).unwrap()).await.unwrap();
        let r4 = read_reply_for_id(&mut recv, 4).await;
        assert_eq!(r4["r"]["live"], true);

        // 3. Pending approval appears on followed session -> immediate state event on follow poll (~550ms).
        let waiting_step = json!({
            "requestedInteraction": {
                "runCommand": { "proposedCommandLine": "cargo test" }
            }
        });
        backend
            .set_waiting("c-open", "waiting", vec![(1, waiting_step)])
            .await;
        let state_waiting = read_event_named(&mut recv, "state", 1_600).await;
        let open_entry = state_waiting["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "local::c-open")
            .unwrap();
        assert_eq!(open_entry["status"], "needsInput");
        assert_eq!(open_entry["unread"], false);

        // 4. Followed c-open finishes (live: true -> false) -> immediate state event; remains unread=false because open.
        let started = tokio::time::Instant::now();
        backend.set_waiting("c-open", "idle", vec![]).await;
        let state_done = read_event_named(&mut recv, "state", 1_600).await;
        assert!(
            started.elapsed() < Duration::from_millis(1_500),
            "follow completion should trigger immediate state emission"
        );
        let open_done = state_done["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "local::c-open")
            .unwrap();
        assert_eq!(open_done["status"], "idle");
        assert_eq!(open_done["unread"], false);

        // 5. Unfollowed c-bg completes (running -> idle) -> unread=true; c-canceled -> unread=false.
        backend.set_status("c-bg", "idle").await;
        backend.set_status("c-canceled", "canceled").await;
        let st_req2 = json!({"id": 5, "m": "state", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&st_req2).unwrap()).await.unwrap();
        let r5 = read_reply_for_id(&mut recv, 5).await;
        let sessions5 = r5["r"]["sessions"].as_array().unwrap();
        let bg_s5 = sessions5.iter().find(|s| s["id"] == "local::c-bg").unwrap();
        let cancel_s5 = sessions5.iter().find(|s| s["id"] == "local::c-canceled").unwrap();
        assert_eq!(bg_s5["unread"], true, "completed unfollowed session must be unread");
        assert_eq!(cancel_s5["unread"], false, "canceled session must not be marked unread");

        // 6. Opening c-bg clears unread and emits updated state.
        let open_bg = json!({"id": 6, "m": "open", "p": {"session": "local::c-bg"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&open_bg).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 6).await;
        let st_req3 = json!({"id": 7, "m": "state", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&st_req3).unwrap()).await.unwrap();
        let r7 = read_reply_for_id(&mut recv, 7).await;
        let bg_s7 = r7["r"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "local::c-bg")
            .unwrap();
        assert_eq!(bg_s7["unread"], false, "opening session must clear unread");

        // 7. Close c-bg, let it run & finish to become unread again, then send clears unread.
        let close_bg = json!({"id": 8, "m": "close", "p": {"session": "local::c-bg"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&close_bg).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 8).await;

        backend.set_status("c-bg", "running").await;
        let st_run = json!({"id": 9, "m": "state", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&st_run).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 9).await;

        backend.set_status("c-bg", "idle").await;
        let st_idle = json!({"id": 10, "m": "state", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&st_idle).unwrap()).await.unwrap();
        let r10 = read_reply_for_id(&mut recv, 10).await;
        let bg_s10 = r10["r"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "local::c-bg")
            .unwrap();
        assert_eq!(bg_s10["unread"], true);

        let send_bg = json!({"id": 11, "m": "send", "p": {"session": "local::c-bg", "text": "next"}});
        frame::write_frame(&mut send, &serde_json::to_vec(&send_bg).unwrap()).await.unwrap();
        let _ = read_reply_for_id(&mut recv, 11).await;
        let st_after_send = json!({"id": 12, "m": "state", "p": {}});
        frame::write_frame(&mut send, &serde_json::to_vec(&st_after_send).unwrap()).await.unwrap();
        let r12 = read_reply_for_id(&mut recv, 12).await;
        let bg_s12 = r12["r"]["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "local::c-bg")
            .unwrap();
        assert_eq!(bg_s12["unread"], false, "sending to an unread session must clear unread");

        mgr.stop_transport().await;
        phone_ep.close().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
