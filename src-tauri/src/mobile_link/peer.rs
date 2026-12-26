//! BaoCode Link v2 peer framing & RPC dispatch over an `iroh::endpoint::Connection`.
//!
//! Wire format on streams:
//! - Request:  `{"id": 1, "m": "send", "p": {...}}`
//! - Answer:   `{"id": 1, "r": ...}` or `{"id": 1, "e": {"c": "code", "m": "msg"}}`
//! - Event:    `{"ev": "session", "p": ...}`
//!
//! The dialler (phone) opens the first bidirectional stream as the control stream.
//! Subsequent bidirectional streams carry single bulk requests (e.g. `read`, `files`, `image`).

use super::{
    frame::{read_frame, write_frame},
    pairing::{is_lan_socket_addr, parse_hex32},
};
use anyhow::{Context, Result};
use iroh::endpoint::{Connection, RecvStream, SendStream, VarInt};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::sync::mpsc;

pub mod link_errors {
    pub const UNPAIRED: &str = "unpaired";
    pub const BAD_TOKEN: &str = "badToken";
    pub const NOT_FOUND: &str = "notFound";
    pub const NOT_PAIRING: &str = "notPairing";
    pub const BUSY: &str = "busy";
    pub const REJECTED: &str = "rejected";
    pub const UNSUPPORTED: &str = "unsupported";
    pub const UNKNOWN: &str = "unknown";
    pub const FAILED: &str = "failed";
}

#[derive(Debug, Clone)]
pub struct LinkRpcError {
    pub code: String,
    pub message: String,
}

impl LinkRpcError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for LinkRpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for LinkRpcError {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionPathInfo {
    /// `"lan"`, `"direct"`, or `"relay"`
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_addr: Option<String>,
}

pub fn inspect_connection_path(conn: &Connection) -> Option<ConnectionPathInfo> {
    let paths = conn.paths();
    let selected = paths
        .iter()
        .find(|p| p.is_selected())
        .or_else(|| paths.iter().next())?;
    let rtt_ms = Some(selected.rtt().as_millis() as u64);
    match selected.remote_addr() {
        iroh::TransportAddr::Relay(url) => Some(ConnectionPathInfo {
            kind: "relay".to_owned(),
            rtt_ms,
            relay: Some(url.to_string()),
            remote_addr: None,
        }),
        iroh::TransportAddr::Ip(sock) => Some(ConnectionPathInfo {
            kind: if is_lan_socket_addr(sock) {
                "lan".to_owned()
            } else {
                "direct".to_owned()
            },
            rtt_ms,
            relay: None,
            remote_addr: Some(sock.to_string()),
        }),
        _ => None,
    }
}

pub type RpcHandlerFuture = Pin<Box<dyn Future<Output = std::result::Result<Value, LinkRpcError>> + Send>>;
pub type RpcHandler =
    Arc<dyn Fn(String, Map<String, Value>) -> RpcHandlerFuture + Send + Sync>;

#[derive(Clone)]
pub struct LinkPeerHandle {
    pub remote_id: String,
    pub remote_key: [u8; 32],
    tx: mpsc::UnboundedSender<Vec<u8>>,
    conn: Connection,
}

impl LinkPeerHandle {
    pub fn emit(&self, event: &str, payload: Option<Value>) {
        let msg = match payload {
            Some(p) => json!({ "ev": event, "p": p }),
            None => json!({ "ev": event }),
        };
        if let Ok(bytes) = serde_json::to_vec(&msg) {
            let _ = self.tx.send(bytes);
        }
    }

    pub fn send_json(&self, value: &Value) {
        if let Ok(bytes) = serde_json::to_vec(value) {
            let _ = self.tx.send(bytes);
        }
    }

    pub fn path(&self) -> Option<ConnectionPathInfo> {
        inspect_connection_path(&self.conn)
    }

    /// Opens an outbound unidirectional QUIC stream for Phase 4 raw `MediaFrame` streaming.
    pub async fn open_uni(&self) -> Result<SendStream> {
        Ok(self.conn.open_uni().await?)
    }

    pub fn close(&self) {
        self.conn.close(VarInt::from_u32(0), b"closed");
    }
}

pub struct AcceptedPeer {
    pub handle: LinkPeerHandle,
    control_recv: RecvStream,
    conn: Connection,
}

impl AcceptedPeer {
    /// Accepts the first bidirectional stream from the phone (control stream) within 10s.
    pub async fn accept(conn: Connection) -> Result<Self> {
        let remote_id = super::pairing::hex_lower(conn.remote_id().as_bytes());
        let remote_key = parse_hex32(&remote_id).context("Invalid remote iroh public key")?;
        let (control_send, control_recv) =
            tokio::time::timeout(Duration::from_secs(10), conn.accept_bi())
                .await
                .context("Timed out waiting for phone control stream")?
                .context("Failed accepting control stream")?;

        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        tokio::spawn(async move {
            let mut send: SendStream = control_send;
            while let Some(payload) = rx.recv().await {
                if write_frame(&mut send, &payload).await.is_err() {
                    break;
                }
            }
            let _ = send.finish();
        });

        let handle = LinkPeerHandle {
            remote_id,
            remote_key,
            tx,
            conn: conn.clone(),
        };
        Ok(Self {
            handle,
            control_recv,
            conn,
        })
    }

    /// Drives both the control stream and any additional bulk request streams until the connection ends.
    pub async fn run(
        self,
        handler: RpcHandler,
        on_event: Option<Arc<dyn Fn(String, Value) + Send + Sync>>,
    ) {
        let handle = self.handle.clone();
        let conn = self.conn.clone();
        let bulk_handler = handler.clone();

        // Accept concurrent bulk streams opened by the phone (each carries 1 request + 1 reply)
        let bulk_task = tokio::spawn(async move {
            while let Ok((mut send, mut recv)) = conn.accept_bi().await {
                let h = bulk_handler.clone();
                tokio::spawn(async move {
                    if let Ok(Some(bytes)) = read_frame(&mut recv).await {
                        let response = dispatch_rpc_bytes(&bytes, &h).await;
                        if let Some(reply_val) = response
                            && let Ok(reply_bytes) = serde_json::to_vec(&reply_val)
                        {
                            let _ = write_frame(&mut send, &reply_bytes).await;
                        }
                    }
                    let _ = send.finish();
                });
            }
        });

        // Drive control stream messages
        let mut recv = self.control_recv;
        while let Ok(Some(bytes)) = read_frame(&mut recv).await {
            let parsed: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let Some(obj) = parsed.as_object() else {
                continue;
            };
            // Incoming event from phone (e.g. `{"ev": "ack", "p": {"session": ..., "seq": ...}}`)
            if let Some(ev) = obj.get("ev").and_then(Value::as_str) {
                if let Some(ref cb) = on_event {
                    let payload = obj.get("p").cloned().unwrap_or(Value::Null);
                    cb(ev.to_owned(), payload);
                }
                continue;
            }
            // Incoming RPC request on control stream
            if let (Some(id), Some(method)) = (obj.get("id").cloned(), obj.get("m").and_then(Value::as_str)) {
                let method = method.to_owned();
                let params = obj
                    .get("p")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let h = handler.clone();
                let reply_handle = handle.clone();
                tokio::spawn(async move {
                    let reply = match h(method, params).await {
                        Ok(result) => json!({ "id": id, "r": result }),
                        Err(err) => json!({
                            "id": id,
                            "e": { "c": err.code, "m": err.message }
                        }),
                    };
                    reply_handle.send_json(&reply);
                });
            }
        }

        bulk_task.abort();
        handle.close();
    }
}

async fn dispatch_rpc_bytes(bytes: &[u8], handler: &RpcHandler) -> Option<Value> {
    let parsed: Value = serde_json::from_slice(bytes).ok()?;
    let obj = parsed.as_object()?;
    let id = obj.get("id").cloned().unwrap_or(json!(0));
    let method = obj.get("m").and_then(Value::as_str)?.to_owned();
    let params = obj
        .get("p")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let reply = match handler(method, params).await {
        Ok(result) => json!({ "id": id, "r": result }),
        Err(err) => json!({
            "id": id,
            "e": { "c": err.code, "m": err.message }
        }),
    };
    Some(reply)
}
