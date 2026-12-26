//! Unified binary media-frame & high-frequency input protocol, latest-frame drop-oldest
//! backpressure slot, AIMD quality controller, and multi-subscriber `BrowserScreencastHub`.
//!
//! Wire layout (strictly Big-Endian, aligned with Design Doc Section 3.1):
//!
//! Outer envelope (`remote_workspace::protocol::BinaryPacket`, 9 bytes):
//!   [0]    u8  kind       (`MediaFrame = 1`, `MediaInput = 2`)
//!   [1..5] u32 stream_id  (non-zero monotonic subscription ID assigned by host)
//!   [5..9] u32 seq        (frameSeq for MediaFrame; clientSeq for MediaInput)
//!
//! Inner `MediaFrame` payload (24-byte fixed header + variable `image_bytes`):
//!   [0]      u8  ver_flags      (high nibble = 0x1; bit0=FULL_FRAME, bit1=AI_CONTROLLING,
//!                                bit2=DEGRADED, bit3=PREEMPTED)
//!   [1]      u8  codec          (1=JPEG, 2=WebP, 3=PNG)
//!   [2..4]   u16 dpr_x100       (round(dpr * 100), e.g., 200 = 2.0x)
//!   [4..6]   u16 css_width      (logical viewport width in CSS px)
//!   [6..8]   u16 css_height     (logical viewport height in CSS px)
//!   [8..10]  u16 pixel_width    (actual encoded image width)
//!   [10..12] u16 pixel_height   (actual encoded image height)
//!   [12..16] u32 cdp_session_id (CDP `Page.screencastFrame.sessionId`)
//!   [16..24] u64 capture_ts_ms  (host epoch ms timestamp)
//!   [24..]   [u8] image_bytes   (<= MAX_MEDIA_FRAME_BYTES = 4 MiB)
//!
//! Inner `MediaInput` payload:
//!   - 0x01 FRAME_ACK    (13 B): [u8 1][u32 ack_frame_seq][u32 cdp_session_id][u16 client_decode_ms][u16 queued_ms]
//!   - 0x02 POINTER_MOVE (12 B): [u8 2][u8 buttons][u8 modifiers][u8 0][f32 x][f32 y]
//!   - 0x03 WHEEL        (20 B): [u8 3][u8 modifiers][u16 0][f32 x][f32 y][f32 delta_x][f32 delta_y]

use crate::{
    mobile_link::pairing::now_epoch_ms,
    remote_workspace::protocol::{BinaryChannelKind, BinaryPacket},
};
pub use crate::remote_workspace::protocol::LatestFrameSlot;
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
};

pub const MEDIA_FRAME_VERSION: u8 = 1;
pub const MEDIA_FRAME_HEADER_BYTES: usize = 24;
pub const MAX_MEDIA_FRAME_BYTES: usize = 4 << 20; // 4 MiB hard cap

pub const FLAG_FULL_FRAME: u8 = 1 << 0;
pub const FLAG_AI_CONTROLLING: u8 = 1 << 1;
pub const FLAG_DEGRADED: u8 = 1 << 2;
pub const FLAG_PREEMPTED: u8 = 1 << 3;

pub const OP_FRAME_ACK: u8 = 0x01;
pub const OP_POINTER_MOVE: u8 = 0x02;
pub const OP_WHEEL: u8 = 0x03;

pub const FRAME_ACK_BYTES: usize = 13;
pub const POINTER_MOVE_BYTES: usize = 12;
pub const WHEEL_BYTES: usize = 20;

pub const MAX_IN_FLIGHT_CDP_FRAMES: usize = 2;
pub const FALLBACK_ACK_TIMEOUT_MS: u64 = 350;
pub const STATIC_HIRES_IDLE_MS: u64 = 300;
pub const WEAK_NET_RTT_THRESHOLD_MS: u64 = 120;
pub const RECOVERY_RTT_THRESHOLD_MS: u64 = 80;
pub const RECOVERY_STABLE_WINDOW_MS: u64 = 3_000;
pub const DROP_WINDOW_MS: u64 = 2_000;
pub const WEAK_NET_DROP_THRESHOLD: usize = 3;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MediaCodec {
    Jpeg = 1,
    Webp = 2,
    Png = 3,
}

impl MediaCodec {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::Jpeg),
            2 => Some(Self::Webp),
            3 => Some(Self::Png),
            _ => None,
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Png => "image/png",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaFramePayload {
    pub flags: u8,
    pub codec: MediaCodec,
    pub dpr_x100: u16,
    pub css_width: u16,
    pub css_height: u16,
    pub pixel_width: u16,
    pub pixel_height: u16,
    pub cdp_session_id: u32,
    pub capture_ts_ms: u64,
    pub image_bytes: Vec<u8>,
}

impl MediaFramePayload {
    pub fn encode(&self) -> Result<Vec<u8>> {
        if self.image_bytes.len() > MAX_MEDIA_FRAME_BYTES {
            bail!(
                "MediaFrame image payload ({} bytes) exceeds limit ({MAX_MEDIA_FRAME_BYTES})",
                self.image_bytes.len()
            );
        }
        let ver_flags = (MEDIA_FRAME_VERSION << 4) | (self.flags & 0x0f);
        let mut out = Vec::with_capacity(MEDIA_FRAME_HEADER_BYTES + self.image_bytes.len());
        out.push(ver_flags);
        out.push(self.codec as u8);
        out.extend_from_slice(&self.dpr_x100.to_be_bytes());
        out.extend_from_slice(&self.css_width.to_be_bytes());
        out.extend_from_slice(&self.css_height.to_be_bytes());
        out.extend_from_slice(&self.pixel_width.to_be_bytes());
        out.extend_from_slice(&self.pixel_height.to_be_bytes());
        out.extend_from_slice(&self.cdp_session_id.to_be_bytes());
        out.extend_from_slice(&self.capture_ts_ms.to_be_bytes());
        out.extend_from_slice(&self.image_bytes);
        Ok(out)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        if bytes.len() < MEDIA_FRAME_HEADER_BYTES {
            bail!(
                "MediaFrame payload shorter than {} bytes ({} bytes)",
                MEDIA_FRAME_HEADER_BYTES,
                bytes.len()
            );
        }
        let ver = bytes[0] >> 4;
        if ver != MEDIA_FRAME_VERSION {
            bail!("Unsupported MediaFrame version: {ver}");
        }
        let flags = bytes[0] & 0x0f;
        let codec = MediaCodec::from_u8(bytes[1])
            .ok_or_else(|| anyhow::anyhow!("Unknown MediaCodec: {}", bytes[1]))?;
        let dpr_x100 = u16::from_be_bytes([bytes[2], bytes[3]]);
        let css_width = u16::from_be_bytes([bytes[4], bytes[5]]);
        let css_height = u16::from_be_bytes([bytes[6], bytes[7]]);
        let pixel_width = u16::from_be_bytes([bytes[8], bytes[9]]);
        let pixel_height = u16::from_be_bytes([bytes[10], bytes[11]]);
        let cdp_session_id = u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
        let capture_ts_ms = u64::from_be_bytes([
            bytes[16], bytes[17], bytes[18], bytes[19], bytes[20], bytes[21], bytes[22], bytes[23],
        ]);
        let image_slice = &bytes[MEDIA_FRAME_HEADER_BYTES..];
        if image_slice.len() > MAX_MEDIA_FRAME_BYTES {
            bail!(
                "MediaFrame image payload ({} bytes) exceeds limit ({MAX_MEDIA_FRAME_BYTES})",
                image_slice.len()
            );
        }
        Ok(Self {
            flags,
            codec,
            dpr_x100,
            css_width,
            css_height,
            pixel_width,
            pixel_height,
            cdp_session_id,
            capture_ts_ms,
            image_bytes: image_slice.to_vec(),
        })
    }

    pub fn to_binary_packet(&self, stream_id: u32, frame_seq: u32) -> Result<BinaryPacket> {
        Ok(BinaryPacket {
            kind: BinaryChannelKind::MediaFrame,
            stream_id,
            seq: frame_seq,
            payload: self.encode()?,
        })
    }

    pub fn from_binary_packet(pkt: &BinaryPacket) -> Result<Self> {
        if pkt.kind != BinaryChannelKind::MediaFrame {
            bail!("Expected MediaFrame packet, got {:?}", pkt.kind);
        }
        Self::decode(&pkt.payload)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum MediaInputOp {
    FrameAck {
        ack_frame_seq: u32,
        cdp_session_id: u32,
        client_decode_ms: u16,
        queued_ms: u16,
    },
    PointerMove {
        buttons: u8,
        modifiers: u8,
        x: f32,
        y: f32,
    },
    Wheel {
        modifiers: u8,
        x: f32,
        y: f32,
        delta_x: f32,
        delta_y: f32,
    },
}

impl MediaInputOp {
    pub fn encode(&self) -> Vec<u8> {
        match *self {
            Self::FrameAck {
                ack_frame_seq,
                cdp_session_id,
                client_decode_ms,
                queued_ms,
            } => {
                let mut out = Vec::with_capacity(FRAME_ACK_BYTES);
                out.push(OP_FRAME_ACK);
                out.extend_from_slice(&ack_frame_seq.to_be_bytes());
                out.extend_from_slice(&cdp_session_id.to_be_bytes());
                out.extend_from_slice(&client_decode_ms.to_be_bytes());
                out.extend_from_slice(&queued_ms.to_be_bytes());
                out
            }
            Self::PointerMove {
                buttons,
                modifiers,
                x,
                y,
            } => {
                let mut out = Vec::with_capacity(POINTER_MOVE_BYTES);
                out.push(OP_POINTER_MOVE);
                out.push(buttons);
                out.push(modifiers);
                out.push(0);
                out.extend_from_slice(&x.to_be_bytes());
                out.extend_from_slice(&y.to_be_bytes());
                out
            }
            Self::Wheel {
                modifiers,
                x,
                y,
                delta_x,
                delta_y,
            } => {
                let mut out = Vec::with_capacity(WHEEL_BYTES);
                out.push(OP_WHEEL);
                out.push(modifiers);
                out.extend_from_slice(&0u16.to_be_bytes());
                out.extend_from_slice(&x.to_be_bytes());
                out.extend_from_slice(&y.to_be_bytes());
                out.extend_from_slice(&delta_x.to_be_bytes());
                out.extend_from_slice(&delta_y.to_be_bytes());
                out
            }
        }
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let Some(&op) = bytes.first() else {
            bail!("Empty MediaInput payload");
        };
        match op {
            OP_FRAME_ACK => {
                if bytes.len() != FRAME_ACK_BYTES {
                    bail!(
                        "Invalid FRAME_ACK length: expected {FRAME_ACK_BYTES}, got {}",
                        bytes.len()
                    );
                }
                Ok(Self::FrameAck {
                    ack_frame_seq: u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]),
                    cdp_session_id: u32::from_be_bytes([bytes[5], bytes[6], bytes[7], bytes[8]]),
                    client_decode_ms: u16::from_be_bytes([bytes[9], bytes[10]]),
                    queued_ms: u16::from_be_bytes([bytes[11], bytes[12]]),
                })
            }
            OP_POINTER_MOVE => {
                if bytes.len() != POINTER_MOVE_BYTES {
                    bail!(
                        "Invalid POINTER_MOVE length: expected {POINTER_MOVE_BYTES}, got {}",
                        bytes.len()
                    );
                }
                Ok(Self::PointerMove {
                    buttons: bytes[1],
                    modifiers: bytes[2],
                    x: f32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
                    y: f32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]),
                })
            }
            OP_WHEEL => {
                if bytes.len() != WHEEL_BYTES {
                    bail!(
                        "Invalid WHEEL length: expected {WHEEL_BYTES}, got {}",
                        bytes.len()
                    );
                }
                Ok(Self::Wheel {
                    modifiers: bytes[1],
                    x: f32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
                    y: f32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]),
                    delta_x: f32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]),
                    delta_y: f32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]),
                })
            }
            other => bail!("Unknown MediaInput op: {other:#04x}"),
        }
    }

    pub fn to_binary_packet(&self, stream_id: u32, seq: u32) -> BinaryPacket {
        BinaryPacket {
            kind: BinaryChannelKind::MediaInput,
            stream_id,
            seq,
            payload: self.encode(),
        }
    }
}

// `LatestFrameSlot` is re-exported from `crate::remote_workspace::protocol::LatestFrameSlot`
// to keep dependency flow strictly one-way (`browser -> remote_workspace`).

// ---------------------------------------------------------------------------
// AIMD Adaptive Stream Quality Controller (Static / Normal / WeakNet)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StreamQualityPreset {
    #[default]
    Auto,
    High,
    Balanced,
    LowBandwidth,
    Mobile,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StreamQualityTier {
    StaticHiRes,
    DynamicNormal,
    WeakNetDegraded,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreencastTargetParams {
    pub tier: StreamQualityTier,
    pub jpeg_quality: u8,
    pub every_nth_frame: u8,
    pub scale_factor: f32,
    pub max_width: u16,
    pub degraded: bool,
}

/// Per-subscriber AIMD quality controller implementing the 3-scenario strategy:
/// - Static reading (>= 300ms idle): high-res keyframe (q=88, max 1600px, 0 fps idle).
/// - Normal scrolling (RTT < 60ms, no drops): JPEG q=68, every_nth=2, scale=1.0 (15–20 fps).
/// - Weak network (RTT > 120ms or >= 3 drops in 2s): JPEG q=52, every_nth=5, scale=0.75 (6–10 fps),
///   recovering after 3s of stable RTT < 80ms with zero drops.
#[derive(Debug, Clone)]
pub struct AdaptiveStreamController {
    preset: StreamQualityPreset,
    tier: StreamQualityTier,
    ema_rtt_ms: f64,
    drop_timestamps_ms: VecDeque<u64>,
    stable_since_ms: Option<u64>,
    last_frame_ms: u64,
}

impl AdaptiveStreamController {
    pub fn new(preset: StreamQualityPreset) -> Self {
        let initial_tier = match preset {
            StreamQualityPreset::LowBandwidth | StreamQualityPreset::Mobile => {
                StreamQualityTier::WeakNetDegraded
            }
            _ => StreamQualityTier::DynamicNormal,
        };
        Self {
            preset,
            tier: initial_tier,
            ema_rtt_ms: 25.0,
            drop_timestamps_ms: VecDeque::new(),
            stable_since_ms: None,
            last_frame_ms: 0,
        }
    }

    pub fn tier(&self) -> StreamQualityTier {
        self.tier
    }

    pub fn rtt_ms(&self) -> u64 {
        self.ema_rtt_ms.round() as u64
    }

    pub fn observe_drop(&mut self, now_ms: u64) -> StreamQualityTier {
        self.prune_drop_window(now_ms);
        self.drop_timestamps_ms.push_back(now_ms);
        self.stable_since_ms = None;
        if self.drop_timestamps_ms.len() >= WEAK_NET_DROP_THRESHOLD {
            self.tier = StreamQualityTier::WeakNetDegraded;
        }
        self.tier
    }

    pub fn observe_ack(&mut self, sample_rtt_ms: u64, now_ms: u64) -> StreamQualityTier {
        self.prune_drop_window(now_ms);
        let sample = sample_rtt_ms.min(5_000) as f64;
        self.ema_rtt_ms = self.ema_rtt_ms * 0.7 + sample * 0.3;

        if matches!(
            self.preset,
            StreamQualityPreset::LowBandwidth | StreamQualityPreset::Mobile
        ) {
            self.tier = StreamQualityTier::WeakNetDegraded;
            return self.tier;
        }

        if sample_rtt_ms > WEAK_NET_RTT_THRESHOLD_MS
            || self.ema_rtt_ms > WEAK_NET_RTT_THRESHOLD_MS as f64
            || self.drop_timestamps_ms.len() >= WEAK_NET_DROP_THRESHOLD
        {
            self.tier = StreamQualityTier::WeakNetDegraded;
            self.stable_since_ms = None;
        } else if self.tier == StreamQualityTier::WeakNetDegraded {
            if self.ema_rtt_ms < RECOVERY_RTT_THRESHOLD_MS as f64
                && self.drop_timestamps_ms.is_empty()
            {
                let start = *self.stable_since_ms.get_or_insert(now_ms);
                if now_ms.saturating_sub(start) >= RECOVERY_STABLE_WINDOW_MS {
                    self.tier = StreamQualityTier::DynamicNormal;
                    self.stable_since_ms = None;
                }
            } else {
                self.stable_since_ms = None;
            }
        }
        self.tier
    }

    pub fn observe_frame_emitted(&mut self, now_ms: u64) {
        self.last_frame_ms = now_ms;
    }

    /// Returns `true` when no frame has arrived for >= 300ms so host can emit a crisp static frame.
    pub fn needs_static_hires_refresh(&self, now_ms: u64) -> bool {
        self.last_frame_ms > 0
            && now_ms.saturating_sub(self.last_frame_ms) >= STATIC_HIRES_IDLE_MS
            && self.tier != StreamQualityTier::StaticHiRes
    }

    pub fn target_params(&self) -> ScreencastTargetParams {
        if self.preset == StreamQualityPreset::Mobile {
            return ScreencastTargetParams {
                tier: StreamQualityTier::WeakNetDegraded,
                jpeg_quality: 55,
                every_nth_frame: 6,
                scale_factor: 0.75,
                max_width: 480,
                degraded: false,
            };
        }
        match self.tier {
            StreamQualityTier::StaticHiRes => ScreencastTargetParams {
                tier: StreamQualityTier::StaticHiRes,
                jpeg_quality: 88,
                every_nth_frame: 1,
                scale_factor: 1.0,
                max_width: 1600,
                degraded: false,
            },
            StreamQualityTier::DynamicNormal => ScreencastTargetParams {
                tier: StreamQualityTier::DynamicNormal,
                jpeg_quality: if self.preset == StreamQualityPreset::High { 78 } else { 68 },
                every_nth_frame: 2,
                scale_factor: 1.0,
                max_width: 1280,
                degraded: false,
            },
            StreamQualityTier::WeakNetDegraded => ScreencastTargetParams {
                tier: StreamQualityTier::WeakNetDegraded,
                jpeg_quality: 52,
                every_nth_frame: 5,
                scale_factor: 0.75,
                max_width: 960,
                degraded: true,
            },
        }
    }

    fn prune_drop_window(&mut self, now_ms: u64) {
        while let Some(&front) = self.drop_timestamps_ms.front() {
            if now_ms.saturating_sub(front) > DROP_WINDOW_MS {
                self.drop_timestamps_ms.pop_front();
            } else {
                break;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Multi-subscriber BrowserScreencastHub (Local + Remote WSS + Mobile Link)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct IncomingCdpFrame {
    pub codec: MediaCodec,
    pub dpr_x100: u16,
    pub css_width: u16,
    pub css_height: u16,
    pub pixel_width: u16,
    pub pixel_height: u16,
    pub cdp_session_id: u32,
    pub capture_ts_ms: u64,
    pub ai_controlling: bool,
    pub human_preempted: bool,
    pub image_bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribedStreamInfo {
    pub stream_id: u32,
    pub tab_id: String,
    pub preset: StreamQualityPreset,
}

struct SubscriberEntry {
    stream_id: u32,
    tab_id: String,
    slot: Arc<LatestFrameSlot>,
    controller: AdaptiveStreamController,
    next_seq: u32,
    /// Maps `(frame_seq -> sent_at_ms)` for RTT calculation on FRAME_ACK.
    sent_ts: HashMap<u32, u64>,
}

struct PendingCdpAck {
    cdp_session_id: u32,
    sent_at_ms: u64,
    acked: bool,
}

struct HubInner {
    subscribers: HashMap<u32, SubscriberEntry>,
    in_flight_by_tab: HashMap<String, VecDeque<PendingCdpAck>>,
}

/// Fan-out hub bridging a single per-tab CDP screencast feed to arbitrary local, remote WSS,
/// and mobile_link subscribers with independent drop-oldest slots and fastest-client CDP ACK.
pub struct BrowserScreencastHub {
    next_stream_id: AtomicU32,
    inner: Mutex<HubInner>,
}

impl Default for BrowserScreencastHub {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserScreencastHub {
    pub fn new() -> Self {
        Self {
            next_stream_id: AtomicU32::new(1),
            inner: Mutex::new(HubInner {
                subscribers: HashMap::new(),
                in_flight_by_tab: HashMap::new(),
            }),
        }
    }

    pub fn subscribe(
        &self,
        tab_id: impl Into<String>,
        preset: StreamQualityPreset,
    ) -> (SubscribedStreamInfo, Arc<LatestFrameSlot>) {
        let mut stream_id = self.next_stream_id.fetch_add(1, Ordering::Relaxed);
        if stream_id == 0 {
            stream_id = self.next_stream_id.fetch_add(1, Ordering::Relaxed);
        }
        let tab_id = tab_id.into();
        let slot = Arc::new(LatestFrameSlot::new());
        let entry = SubscriberEntry {
            stream_id,
            tab_id: tab_id.clone(),
            slot: Arc::clone(&slot),
            controller: AdaptiveStreamController::new(preset),
            next_seq: 1,
            sent_ts: HashMap::new(),
        };
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.subscribers.insert(stream_id, entry);
        (
            SubscribedStreamInfo {
                stream_id,
                tab_id,
                preset,
            },
            slot,
        )
    }

    pub fn unsubscribe(&self, stream_id: u32) -> Option<String> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let removed = inner.subscribers.remove(&stream_id)?;
        removed.slot.close();
        let tab_id = removed.tab_id;
        let still_has_subs = inner.subscribers.values().any(|s| s.tab_id == tab_id);
        if !still_has_subs {
            inner.in_flight_by_tab.remove(&tab_id);
        }
        Some(tab_id)
    }

    pub fn resolve_stream_tab(&self, stream_id: u32) -> Option<String> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .subscribers
            .get(&stream_id)
            .map(|s| s.tab_id.clone())
    }

    pub fn subscriber_count_for_tab(&self, tab_id: &str) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .subscribers
            .values()
            .filter(|s| s.tab_id == tab_id)
            .count()
    }

    /// Publishes an incoming CDP screencast frame to all active subscribers of `tab_id`.
    ///
    /// Returns `Some(cdp_session_id)` if the CDP frame should be ACKed immediately (e.g. zero
    /// active subscribers or window overflow fallback); returns `None` when waiting for fastest
    /// subscriber `FRAME_ACK` (up to `MAX_IN_FLIGHT_CDP_FRAMES = 2`).
    pub fn publish_cdp_frame(
        &self,
        tab_id: &str,
        frame: &IncomingCdpFrame,
    ) -> Result<Option<u32>> {
        let now_ms = if frame.capture_ts_ms > 0 {
            frame.capture_ts_ms
        } else {
            now_epoch_ms()
        };
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut delivered = 0usize;

        for sub in inner.subscribers.values_mut() {
            if sub.tab_id != tab_id {
                continue;
            }
            let params = sub.controller.target_params();
            let mut flags = FLAG_FULL_FRAME;
            if frame.ai_controlling {
                flags |= FLAG_AI_CONTROLLING;
            }
            if params.degraded {
                flags |= FLAG_DEGRADED;
            }
            if frame.human_preempted {
                flags |= FLAG_PREEMPTED;
            }

            let payload = MediaFramePayload {
                flags,
                codec: frame.codec,
                dpr_x100: frame.dpr_x100,
                css_width: frame.css_width,
                css_height: frame.css_height,
                pixel_width: frame.pixel_width,
                pixel_height: frame.pixel_height,
                cdp_session_id: frame.cdp_session_id,
                capture_ts_ms: now_ms,
                image_bytes: frame.image_bytes.clone(),
            };
            let seq = sub.next_seq;
            sub.next_seq = sub.next_seq.wrapping_add(1).max(1);
            let pkt = payload.to_binary_packet(sub.stream_id, seq)?;

            sub.sent_ts.insert(seq, now_ms);
            if sub.sent_ts.len() > 32 {
                let min_keep = seq.saturating_sub(16);
                sub.sent_ts.retain(|&k, _| k >= min_keep);
            }
            let dropped_old = sub.slot.push(pkt);
            sub.controller.observe_frame_emitted(now_ms);
            if dropped_old {
                sub.controller.observe_drop(now_ms);
            }
            delivered += 1;
        }

        if delivered == 0 {
            return Ok(Some(frame.cdp_session_id));
        }

        let queue = inner
            .in_flight_by_tab
            .entry(tab_id.to_owned())
            .or_default();
        queue.push_back(PendingCdpAck {
            cdp_session_id: frame.cdp_session_id,
            sent_at_ms: now_ms,
            acked: false,
        });

        // Cap in-flight window to MAX_IN_FLIGHT_CDP_FRAMES; evict oldest unacked frame if exceeded.
        let mut immediate_ack = None;
        while queue.len() > MAX_IN_FLIGHT_CDP_FRAMES {
            if let Some(evicted) = queue.pop_front()
                && !evicted.acked
            {
                immediate_ack = Some(evicted.cdp_session_id);
            }
        }
        Ok(immediate_ack)
    }

    /// Processes a client `FRAME_ACK`. Updates per-subscriber RTT/AIMD and returns
    /// `Some((tab_id, cdp_session_id))` on the FIRST (fastest) subscriber ACK for that CDP frame.
    pub fn handle_frame_ack(
        &self,
        stream_id: u32,
        ack_frame_seq: u32,
        cdp_session_id: u32,
        now_ms: u64,
    ) -> Option<(String, u32)> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let tab_id = {
            let sub = inner.subscribers.get_mut(&stream_id)?;
            if let Some(sent_ms) = sub.sent_ts.remove(&ack_frame_seq) {
                let rtt = now_ms.saturating_sub(sent_ms);
                sub.controller.observe_ack(rtt, now_ms);
            }
            sub.tab_id.clone()
        };

        let queue = inner.in_flight_by_tab.get_mut(&tab_id)?;
        let mut should_ack_cdp = false;
        for item in queue.iter_mut() {
            if item.cdp_session_id == cdp_session_id && !item.acked {
                item.acked = true;
                should_ack_cdp = true;
                break;
            }
        }
        while queue.front().is_some_and(|f| f.acked) {
            queue.pop_front();
        }
        should_ack_cdp.then_some((tab_id, cdp_session_id))
    }

    /// Returns any in-flight CDP frames whose ACK exceeded `FALLBACK_ACK_TIMEOUT_MS` (350ms)
    /// so Chromium's screencast pipeline never stalls on packet loss or background tabs.
    pub fn poll_fallback_acks(&self, now_ms: u64) -> Vec<(String, u32)> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut expired = Vec::new();
        for (tab_id, queue) in &mut inner.in_flight_by_tab {
            for item in queue.iter_mut() {
                if !item.acked && now_ms.saturating_sub(item.sent_at_ms) >= FALLBACK_ACK_TIMEOUT_MS
                {
                    item.acked = true;
                    expired.push((tab_id.clone(), item.cdp_session_id));
                }
            }
            while queue.front().is_some_and(|f| f.acked) {
                queue.pop_front();
            }
        }
        expired
    }

    pub fn effective_params_for_tab(&self, tab_id: &str) -> ScreencastTargetParams {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut best: Option<ScreencastTargetParams> = None;
        for sub in inner.subscribers.values().filter(|s| s.tab_id == tab_id) {
            let p = sub.controller.target_params();
            best = Some(match best {
                None => p,
                Some(cur) => ScreencastTargetParams {
                    tier: if !cur.degraded || !p.degraded {
                        StreamQualityTier::DynamicNormal
                    } else {
                        StreamQualityTier::WeakNetDegraded
                    },
                    jpeg_quality: cur.jpeg_quality.max(p.jpeg_quality),
                    every_nth_frame: cur.every_nth_frame.min(p.every_nth_frame),
                    scale_factor: cur.scale_factor.max(p.scale_factor),
                    max_width: cur.max_width.max(p.max_width),
                    degraded: cur.degraded && p.degraded,
                },
            });
        }
        best.unwrap_or_else(|| AdaptiveStreamController::new(StreamQualityPreset::Auto).target_params())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_frame_and_input_wire_layout_matches_big_endian_spec() {
        let frame = MediaFramePayload {
            flags: FLAG_FULL_FRAME | FLAG_AI_CONTROLLING,
            codec: MediaCodec::Jpeg,
            dpr_x100: 200,
            css_width: 1280,
            css_height: 800,
            pixel_width: 2560,
            pixel_height: 1600,
            cdp_session_id: 77,
            capture_ts_ms: 1_735_000_123_456,
            image_bytes: vec![0xff, 0xd8, 0xff, 0xd9],
        };
        let pkt = frame.to_binary_packet(42, 9).unwrap();
        let raw = pkt.encode();
        // 9B outer + 24B inner + 4B JPEG = 37B
        assert_eq!(raw.len(), 9 + 24 + 4);
        assert_eq!(raw[0], 1); // MediaFrame
        assert_eq!(u32::from_be_bytes([raw[1], raw[2], raw[3], raw[4]]), 42);
        assert_eq!(u32::from_be_bytes([raw[5], raw[6], raw[7], raw[8]]), 9);
        assert_eq!(raw[9], (1 << 4) | FLAG_FULL_FRAME | FLAG_AI_CONTROLLING);
        assert_eq!(raw[10], 1); // JPEG
        assert_eq!(u16::from_be_bytes([raw[11], raw[12]]), 200);
        assert_eq!(u16::from_be_bytes([raw[13], raw[14]]), 1280);
        assert_eq!(u16::from_be_bytes([raw[15], raw[16]]), 800);

        let decoded_pkt = BinaryPacket::decode(&raw).unwrap();
        let decoded_frame = MediaFramePayload::from_binary_packet(&decoded_pkt).unwrap();
        assert_eq!(decoded_frame, frame);

        // MediaInput round-trips & exact byte lengths
        let ack = MediaInputOp::FrameAck {
            ack_frame_seq: 9,
            cdp_session_id: 77,
            client_decode_ms: 4,
            queued_ms: 2,
        };
        let ack_bytes = ack.encode();
        assert_eq!(ack_bytes.len(), FRAME_ACK_BYTES);
        assert_eq!(MediaInputOp::decode(&ack_bytes).unwrap(), ack);

        let mv = MediaInputOp::PointerMove {
            buttons: 1,
            modifiers: 4,
            x: 320.5,
            y: 180.25,
        };
        let mv_bytes = mv.encode();
        assert_eq!(mv_bytes.len(), POINTER_MOVE_BYTES);
        assert_eq!(MediaInputOp::decode(&mv_bytes).unwrap(), mv);

        let wh = MediaInputOp::Wheel {
            modifiers: 2,
            x: 100.0,
            y: 200.0,
            delta_x: -12.5,
            delta_y: 120.0,
        };
        let wh_bytes = wh.encode();
        assert_eq!(wh_bytes.len(), WHEEL_BYTES);
        assert_eq!(MediaInputOp::decode(&wh_bytes).unwrap(), wh);
    }

    #[test]
    fn latest_frame_slot_drops_oldest_and_keeps_freshest() {
        let slot = LatestFrameSlot::new();
        let mk = |seq: u32| BinaryPacket {
            kind: BinaryChannelKind::MediaFrame,
            stream_id: 1,
            seq,
            payload: vec![seq as u8],
        };
        assert!(!slot.push(mk(1)));
        assert!(slot.push(mk(2)));
        assert!(slot.push(mk(3)));
        assert_eq!(slot.dropped_count(), 2);
        let got = slot.try_take().unwrap();
        assert_eq!(got.seq, 3);
        assert!(slot.try_take().is_none());
    }

    #[test]
    fn hub_drives_cdp_ack_from_fastest_subscriber_and_recovers_on_fallback_timeout() {
        let hub = BrowserScreencastHub::new();
        let (fast, fast_slot) = hub.subscribe("tab-1", StreamQualityPreset::Auto);
        let (slow, slow_slot) = hub.subscribe("tab-1", StreamQualityPreset::Auto);

        let frame = IncomingCdpFrame {
            codec: MediaCodec::Jpeg,
            dpr_x100: 100,
            css_width: 1280,
            css_height: 800,
            pixel_width: 1280,
            pixel_height: 800,
            cdp_session_id: 101,
            capture_ts_ms: 1000,
            ai_controlling: false,
            human_preempted: false,
            image_bytes: vec![1, 2, 3],
        };
        assert_eq!(hub.publish_cdp_frame("tab-1", &frame).unwrap(), None);
        assert_eq!(fast_slot.try_take().unwrap().seq, 1);

        // Fast subscriber ACKs -> immediately yields CDP ACK (101)
        assert_eq!(
            hub.handle_frame_ack(fast.stream_id, 1, 101, 1020),
            Some(("tab-1".to_owned(), 101))
        );
        // Slow subscriber ACK arriving later does NOT duplicate CDP ACK
        assert_eq!(hub.handle_frame_ack(slow.stream_id, 1, 101, 1150), None);
        let _ = slow_slot.try_take();

        // Publish frame 102 with no subscriber ACK -> fallback triggers after 350ms
        let mut frame2 = frame;
        frame2.cdp_session_id = 102;
        frame2.capture_ts_ms = 2000;
        assert_eq!(hub.publish_cdp_frame("tab-1", &frame2).unwrap(), None);
        assert!(hub.poll_fallback_acks(2300).is_empty());
        assert_eq!(
            hub.poll_fallback_acks(2400),
            vec![("tab-1".to_owned(), 102)]
        );
    }

    #[test]
    fn aimd_controller_degrades_on_high_rtt_or_drops_and_recovers_after_3s_stable() {
        let mut ctrl = AdaptiveStreamController::new(StreamQualityPreset::Auto);
        assert_eq!(ctrl.tier(), StreamQualityTier::DynamicNormal);

        // 3 drops inside 2s trigger WeakNetDegraded
        ctrl.observe_drop(1000);
        ctrl.observe_drop(1300);
        assert_eq!(ctrl.tier(), StreamQualityTier::DynamicNormal);
        ctrl.observe_drop(1600);
        assert_eq!(ctrl.tier(), StreamQualityTier::WeakNetDegraded);
        assert!(ctrl.target_params().degraded);

        // Wait past drop window and send low-RTT ACKs for 3s to recover
        ctrl.observe_ack(20, 4000);
        assert_eq!(ctrl.tier(), StreamQualityTier::WeakNetDegraded);
        ctrl.observe_ack(20, 6900);
        assert_eq!(ctrl.tier(), StreamQualityTier::WeakNetDegraded);
        ctrl.observe_ack(20, 7100);
        assert_eq!(ctrl.tier(), StreamQualityTier::DynamicNormal);
        assert!(!ctrl.target_params().degraded);
    }
}
