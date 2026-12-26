//! Wire protocol and invite encoding for AntiCode Remote Workspace (Desktop <-> Desktop).
//!
//! Transport runs over TLS 1.3 WebSocket (and is transport-agnostic for future Iroh QUIC):
//! - Text frames carry JSON control messages (auth handshake, RPC invoke/result, stream chunks, events).
//! - Binary frames carry `[u8 channel_type][u32 BE stream_id][u32 BE seq][payload]` for
//!   congestion-droppable Phase 2 browser screencast frames & binary transfers.

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{
    Mutex,
    atomic::{AtomicU64, Ordering},
};
use tokio::sync::Notify;

pub const PROTOCOL_VERSION: u32 = 1;
pub const DEFAULT_REMOTE_PORT: u16 = 47_600;
pub const INVITE_SCHEME: &str = "anticode";
pub const MAX_CONTROL_FRAME_BYTES: usize = 32 << 20;
pub const BINARY_HEADER_BYTES: usize = 9;
pub const MAX_TCP_TUNNEL_CHUNK_BYTES: usize = 64 * 1024;

pub const TCP_TUNNEL_OP_OPEN: u8 = 0x01;
pub const TCP_TUNNEL_OP_OPEN_OK: u8 = 0x02;
pub const TCP_TUNNEL_OP_DATA: u8 = 0x03;
pub const TCP_TUNNEL_OP_CLOSE: u8 = 0x04;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinaryChannelKind {
    MediaFrame = 1,
    MediaInput = 2,
    BinaryBlob = 3,
}

impl BinaryChannelKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::MediaFrame),
            2 => Some(Self::MediaInput),
            3 => Some(Self::BinaryBlob),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryPacket {
    pub kind: BinaryChannelKind,
    pub stream_id: u32,
    pub seq: u32,
    pub payload: Vec<u8>,
}

impl BinaryPacket {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(BINARY_HEADER_BYTES + self.payload.len());
        out.push(self.kind as u8);
        out.extend_from_slice(&self.stream_id.to_be_bytes());
        out.extend_from_slice(&self.seq.to_be_bytes());
        out.extend_from_slice(&self.payload);
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        if bytes.len() < BINARY_HEADER_BYTES {
            bail!("Binary packet shorter than header ({} bytes)", bytes.len());
        }
        let kind = BinaryChannelKind::from_u8(bytes[0])
            .ok_or_else(|| anyhow::anyhow!("Unknown binary channel kind: {}", bytes[0]))?;
        let stream_id = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
        let seq = u32::from_be_bytes([bytes[5], bytes[6], bytes[7], bytes[8]]);
        Ok(Self {
            kind,
            stream_id,
            seq,
            payload: bytes[BINARY_HEADER_BYTES..].to_vec(),
        })
    }
}

/// Single-slot drop-oldest buffer for `BinaryPacket` frames.
/// Ensures congested consumers always receive the freshest frame without FIFO latency buildup.
pub struct LatestFrameSlot {
    state: Mutex<(Option<BinaryPacket>, bool)>,
    notify: Notify,
    dropped: AtomicU64,
}

impl Default for LatestFrameSlot {
    fn default() -> Self {
        Self::new()
    }
}

impl LatestFrameSlot {
    pub fn new() -> Self {
        Self {
            state: Mutex::new((None, false)),
            notify: Notify::new(),
            dropped: AtomicU64::new(0),
        }
    }

    /// Inserts a packet, atomically overwriting any unconsumed older packet.
    /// Returns `true` if an older packet was dropped.
    pub fn push(&self, pkt: BinaryPacket) -> bool {
        let replaced = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.1 {
                return false;
            }
            guard.0.replace(pkt).is_some()
        };
        if replaced {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        self.notify.notify_one();
        replaced
    }

    pub async fn take_next(&self) -> Option<BinaryPacket> {
        loop {
            let notified = self.notify.notified();
            {
                let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(pkt) = guard.0.take() {
                    return Some(pkt);
                }
                if guard.1 {
                    return None;
                }
            }
            notified.await;
        }
    }

    pub fn try_take(&self) -> Option<BinaryPacket> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .0
            .take()
    }

    pub fn close(&self) {
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.1 = true;
        }
        self.notify.notify_waiters();
    }

    pub fn is_closed(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).1
    }

    pub fn dropped_count(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

/// Zero-re-encode single-slot drop-oldest buffer for raw encoded `BinaryPacket` bytes
/// (used on the Remote Workspace client side to forward WSS binary frames directly to
/// Tauri `Channel<InvokeResponseBody::Raw>` without decoding or Base64 encoding).
pub struct LatestRawFrameSlot {
    state: Mutex<(Option<Vec<u8>>, bool)>,
    notify: Notify,
    dropped: AtomicU64,
}

impl Default for LatestRawFrameSlot {
    fn default() -> Self {
        Self::new()
    }
}

impl LatestRawFrameSlot {
    pub fn new() -> Self {
        Self {
            state: Mutex::new((None, false)),
            notify: Notify::new(),
            dropped: AtomicU64::new(0),
        }
    }

    pub fn push(&self, raw: Vec<u8>) -> bool {
        let replaced = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.1 {
                return false;
            }
            guard.0.replace(raw).is_some()
        };
        if replaced {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
        self.notify.notify_one();
        replaced
    }

    pub async fn take_next(&self) -> Option<Vec<u8>> {
        loop {
            let notified = self.notify.notified();
            {
                let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(raw) = guard.0.take() {
                    return Some(raw);
                }
                if guard.1 {
                    return None;
                }
            }
            notified.await;
        }
    }

    pub fn try_take(&self) -> Option<Vec<u8>> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .0
            .take()
    }

    pub fn close(&self) {
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.1 = true;
        }
        self.notify.notify_waiters();
    }

    pub fn dropped_count(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

/// Multiplexed loopback TCP port-forwarding sub-frame carried inside
/// `BinaryChannelKind::BinaryBlob = 3` (`stream_id = conn_id`, `seq = chunk_seq`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TcpTunnelFrame {
    /// Client -> Host: request TCP connection to host `127.0.0.1:<target_port>`.
    Open { target_port: u16 },
    /// Host -> Client: loopback connection established.
    OpenOk,
    /// Bidirectional raw TCP stream chunk (<= `MAX_TCP_TUNNEL_CHUNK_BYTES`).
    Data(Vec<u8>),
    /// Bidirectional graceful/error close with optional UTF-8 reason.
    Close { reason: String },
}

impl TcpTunnelFrame {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Self::Open { target_port } => {
                let mut out = Vec::with_capacity(3);
                out.push(TCP_TUNNEL_OP_OPEN);
                out.extend_from_slice(&target_port.to_be_bytes());
                out
            }
            Self::OpenOk => vec![TCP_TUNNEL_OP_OPEN_OK],
            Self::Data(chunk) => {
                let mut out = Vec::with_capacity(1 + chunk.len());
                out.push(TCP_TUNNEL_OP_DATA);
                out.extend_from_slice(chunk);
                out
            }
            Self::Close { reason } => {
                let bytes = reason.as_bytes();
                let len = bytes.len().min(512);
                let mut out = Vec::with_capacity(1 + len);
                out.push(TCP_TUNNEL_OP_CLOSE);
                out.extend_from_slice(&bytes[..len]);
                out
            }
        }
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let Some(&op) = bytes.first() else {
            bail!("Empty TcpTunnelFrame payload");
        };
        match op {
            TCP_TUNNEL_OP_OPEN => {
                if bytes.len() != 3 {
                    bail!("Invalid TcpTunnelFrame::Open length: {}", bytes.len());
                }
                let target_port = u16::from_be_bytes([bytes[1], bytes[2]]);
                if target_port == 0 {
                    bail!("TcpTunnelFrame::Open target_port cannot be 0");
                }
                Ok(Self::Open { target_port })
            }
            TCP_TUNNEL_OP_OPEN_OK => Ok(Self::OpenOk),
            TCP_TUNNEL_OP_DATA => {
                let data = &bytes[1..];
                if data.len() > MAX_TCP_TUNNEL_CHUNK_BYTES {
                    bail!(
                        "TcpTunnelFrame::Data ({} bytes) exceeds limit ({MAX_TCP_TUNNEL_CHUNK_BYTES})",
                        data.len()
                    );
                }
                Ok(Self::Data(data.to_vec()))
            }
            TCP_TUNNEL_OP_CLOSE => Ok(Self::Close {
                reason: String::from_utf8_lossy(&bytes[1..]).into_owned(),
            }),
            other => bail!("Unknown TcpTunnelFrame op: {other:#04x}"),
        }
    }

    pub fn to_binary_packet(&self, conn_id: u32, seq: u32) -> BinaryPacket {
        BinaryPacket {
            kind: BinaryChannelKind::BinaryBlob,
            stream_id: conn_id,
            seq,
            payload: self.encode(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum ClientMessage {
    Hello {
        version: u32,
        client_name: String,
        system: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pair_code: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token: Option<String>,
    },
    Invoke {
        id: u64,
        command: String,
        #[serde(default)]
        args: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stream_id: Option<String>,
    },
    CancelStream {
        stream_id: String,
    },
    Ping {
        ts: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum ServerMessage {
    HelloOk {
        version: u32,
        host_id: String,
        host_name: String,
        app_version: String,
        fingerprint: String,
        client_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        issued_token: Option<String>,
    },
    HelloErr {
        code: String,
        message: String,
    },
    Result {
        id: u64,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    StreamChunk {
        stream_id: String,
        payload: Value,
    },
    StreamEnd {
        stream_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Event {
        event: String,
        payload: Value,
    },
    Pong {
        ts: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInvite {
    pub v: u32,
    pub name: String,
    pub addr: String,
    pub fp: String,
    pub code: String,
    pub x: u64,
}

impl ConnectionInvite {
    pub fn to_uri(&self) -> Result<String> {
        let raw = serde_json::to_vec(self)?;
        let encoded = URL_SAFE_NO_PAD.encode(raw);
        Ok(format!("{INVITE_SCHEME}://connect?d={encoded}"))
    }

    pub fn parse_uri(input: &str) -> Result<Self> {
        let trimmed = input.trim();
        let prefix = format!("{INVITE_SCHEME}://connect?d=");
        let encoded = trimmed
            .strip_prefix(&prefix)
            .ok_or_else(|| anyhow::anyhow!("无效的 AntiCode 连接码格式。"))?;
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded.trim().trim_end_matches('='))
            .context("连接码解码失败。")?;
        let invite: Self = serde_json::from_slice(&bytes).context("连接码内容解析失败。")?;
        if invite.v != PROTOCOL_VERSION {
            bail!("连接码协议版本不兼容（v{}）。", invite.v);
        }
        if invite.addr.trim().is_empty() || invite.code.trim().is_empty() {
            bail!("连接码缺少主机地址或配对码。");
        }
        Ok(invite)
    }
}

/// Optional lightweight UI handoff state stored on the host so company/home
/// can resume the exact active conversation and open file tabs without screen mirroring.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceHandoffSnapshot {
    #[serde(default)]
    pub active_host: String,
    #[serde(default)]
    pub active_project: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_cascade_id: Option<String>,
    #[serde(default)]
    pub open_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_file: Option<String>,
    #[serde(default)]
    pub updated_at_ms: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_packet_and_invite_uri_round_trip() {
        let pkt = BinaryPacket {
            kind: BinaryChannelKind::MediaFrame,
            stream_id: 42,
            seq: 9,
            payload: vec![0xff, 0xd8, 0xff, 0xe0],
        };
        let decoded = BinaryPacket::decode(&pkt.encode()).unwrap();
        assert_eq!(decoded, pkt);

        let invite = ConnectionInvite {
            v: PROTOCOL_VERSION,
            name: "家里 Mac".into(),
            addr: "203.0.113.10:47600".into(),
            fp: "AA:BB:CC".into(),
            code: "ABCD-EFGH".into(),
            x: 1_900_000_000,
        };
        let uri = invite.to_uri().unwrap();
        assert!(uri.starts_with("anticode://connect?d="));
        assert_eq!(ConnectionInvite::parse_uri(&uri).unwrap(), invite);

        for frame in [
            TcpTunnelFrame::Open { target_port: 5173 },
            TcpTunnelFrame::OpenOk,
            TcpTunnelFrame::Data(b"GET / HTTP/1.1\r\n\r\n".to_vec()),
            TcpTunnelFrame::Close {
                reason: "done".into(),
            },
        ] {
            let bin = frame.to_binary_packet(7, 3);
            let rt = BinaryPacket::decode(&bin.encode()).unwrap();
            assert_eq!(rt.kind, BinaryChannelKind::BinaryBlob);
            assert_eq!(TcpTunnelFrame::decode(&rt.payload).unwrap(), frame);
        }
    }
}
