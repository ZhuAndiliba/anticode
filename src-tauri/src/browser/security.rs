//! Host-side browser security guard, L3 protocol/SSRF/DNS-rebinding blocker,
//! sensitive data redactor, and Human-Always-Wins takeover lock.
//!
//! Enforces:
//! - L3 hard blocks (even under `auto_all` / Decision 2):
//!   * Blocked protocols: `file:`, `chrome:`, `chrome-extension:`, `devtools:`, `view-source:`,
//!     `javascript:`, `data:` (only `http:`, `https:`, and `about:blank` are allowed).
//!   * Cloud metadata & link-local: `169.254.0.0/16`, `fe80::/10`, `0.0.0.0/8`, `::`,
//!     `metadata.google.internal`, `metadata.goog`, `100.100.100.200`.
//!   * Host control-plane port blacklist: `remote_workspace` port (default 47600), managed LS
//!     ports, built-in browser HTTP MCP port, and Chrome CDP debugging port.
//!   * Private network ranges (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`, `100.64/10`):
//!     blocked by default unless explicitly allowlisted per session; `127.0.0.1`/`localhost`
//!     non-blacklisted dev ports remain allowed.
//!   * IPv4-mapped IPv6 addresses (`::ffff:169.254.169.254`, `::ffff:127.0.0.1`, etc.) are
//!     canonicalized to IPv4 before checking to eliminate dual-stack SSRF bypasses.
//! - Decision 1 (Human-Always-Wins Takeover Lock):
//!   * When a user preempts a tab (`HumanTakeover`), ALL AI MCP calls — including L0 read-only
//!     (`browser_screenshot`, `browser_snapshot`, `browser_state`, etc.), L1 interact, and L2
//!     `browser_eval` — are immediately rejected with `ERR_HUMAN_TAKEOVER` and any in-flight AI
//!     action is cancelled via a watch channel.
//!   * Only an explicit user call to `release_human_takeover` restores `Idle` (never auto-expires).

use crate::{
    approval_policy::BrowserToolRiskTier,
    mobile_link::pairing::now_epoch_ms,
    remote_workspace::protocol::DEFAULT_REMOTE_PORT,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    pin::Pin,
    sync::{Arc, RwLock},
};
use tokio::sync::{broadcast, watch};
use url::Url;
use uuid::Uuid;

pub const ERR_HUMAN_TAKEOVER: &str = "ERR_HUMAN_TAKEOVER";
pub const AI_LEASE_TTL_MS: u64 = 10_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "camelCase")]
pub enum SecurityBlockReason {
    InvalidUrl { message: String },
    BlockedScheme { scheme: String },
    BlockedCloudMetadata { target: String },
    BlockedHostControlPort { port: u16 },
    PrivateNetworkRequiresAllowlist { host: String, ip: String },
    DnsResolutionFailed { host: String, message: String },
}

impl std::fmt::Display for SecurityBlockReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidUrl { message } => write!(f, "无效的网址：{message}"),
            Self::BlockedScheme { scheme } => {
                write!(f, "安全策略禁止访问协议 '{scheme}://'。")
            }
            Self::BlockedCloudMetadata { target } => {
                write!(f, "安全策略已拦截云元数据或链路本地地址：{target}。")
            }
            Self::BlockedHostControlPort { port } => {
                write!(f, "安全策略禁止浏览器访问宿主机控制面端口 :{port}。")
            }
            Self::PrivateNetworkRequiresAllowlist { host, ip } => {
                write!(
                    f,
                    "访问私有内网目标 {host}（{ip}）需要显式加入本会话白名单。"
                )
            }
            Self::DnsResolutionFailed { host, message } => {
                write!(f, "无法解析主机名 {host}：{message}")
            }
        }
    }
}

impl std::error::Error for SecurityBlockReason {}

/// Dynamic host control-plane port blacklist shared between browser navigation guard
/// and Phase 4 remote_workspace TCP port-forwarding server.
#[derive(Debug, Clone)]
pub struct BlockedLocalPorts {
    ports: Arc<RwLock<HashSet<u16>>>,
}

impl Default for BlockedLocalPorts {
    fn default() -> Self {
        let mut set = HashSet::new();
        set.insert(DEFAULT_REMOTE_PORT);
        Self {
            ports: Arc::new(RwLock::new(set)),
        }
    }
}

impl BlockedLocalPorts {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn block_port(&self, port: u16) {
        if port == 0 {
            return;
        }
        if let Ok(mut guard) = self.ports.write() {
            guard.insert(port);
        }
    }

    pub fn unblock_port(&self, port: u16) {
        if port == DEFAULT_REMOTE_PORT {
            return;
        }
        if let Ok(mut guard) = self.ports.write() {
            guard.remove(&port);
        }
    }

    pub fn is_blocked(&self, port: u16) -> bool {
        self.ports
            .read()
            .map(|guard| guard.contains(&port))
            .unwrap_or(true)
    }

    pub fn snapshot(&self) -> Vec<u16> {
        let mut list: Vec<u16> = self
            .ports
            .read()
            .map(|g| g.iter().copied().collect())
            .unwrap_or_default();
        list.sort_unstable();
        list
    }
}

/// Abstract DNS resolver so L3 SSRF & DNS-rebinding checks can be tested deterministically offline.
pub trait HostDnsResolver: Send + Sync {
    fn resolve(
        &self,
        host: String,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>>;
}

pub struct SystemDnsResolver;

impl HostDnsResolver for SystemDnsResolver {
    fn resolve(
        &self,
        host: String,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>> {
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((host.as_str(), port)).await?;
            Ok(addrs.map(|sa: SocketAddr| sa.ip()).collect())
        })
    }
}

/// Evaluates L3 protocol, cloud metadata, control-plane port, private-network SSRF,
/// and high-risk external domain warnings.
#[derive(Clone)]
pub struct BrowserSecurityGuard {
    blocked_local_ports: BlockedLocalPorts,
    allowed_private_hosts: Arc<RwLock<HashSet<String>>>,
}

impl Default for BrowserSecurityGuard {
    fn default() -> Self {
        Self::new(BlockedLocalPorts::new())
    }
}

impl BrowserSecurityGuard {
    pub fn new(blocked_local_ports: BlockedLocalPorts) -> Self {
        Self {
            blocked_local_ports,
            allowed_private_hosts: Arc::new(RwLock::new(HashSet::new())),
        }
    }

    pub fn blocked_local_ports(&self) -> BlockedLocalPorts {
        self.blocked_local_ports.clone()
    }

    pub fn allow_private_host(&self, host: &str) {
        let norm = normalize_host_token(host);
        if !norm.is_empty()
            && let Ok(mut guard) = self.allowed_private_hosts.write()
        {
            guard.insert(norm);
        }
    }

    pub fn revoke_private_host(&self, host: &str) {
        let norm = normalize_host_token(host);
        if let Ok(mut guard) = self.allowed_private_hosts.write() {
            guard.remove(&norm);
        }
    }

    pub fn is_private_host_allowed(&self, host: &str) -> bool {
        let norm = normalize_host_token(host);
        self.allowed_private_hosts
            .read()
            .map(|guard| guard.contains(&norm))
            .unwrap_or(false)
    }

    /// Synchronous URL/host/literal-IP L3 check (fast path before navigation or request).
    pub fn validate_navigation_url(&self, raw_url: &str) -> Result<Url, SecurityBlockReason> {
        let trimmed = raw_url.trim();
        if trimmed.eq_ignore_ascii_case("about:blank") {
            return Url::parse("about:blank").map_err(|e| SecurityBlockReason::InvalidUrl {
                message: e.to_string(),
            });
        }
        let parsed = Url::parse(trimmed).map_err(|e| SecurityBlockReason::InvalidUrl {
            message: e.to_string(),
        })?;
        let scheme = parsed.scheme().to_ascii_lowercase();
        if !matches!(scheme.as_str(), "http" | "https") {
            return Err(SecurityBlockReason::BlockedScheme { scheme });
        }
        let host = parsed
            .host_str()
            .map(normalize_host_token)
            .filter(|h| !h.is_empty())
            .ok_or_else(|| SecurityBlockReason::InvalidUrl {
                message: "URL 缺少主机名。".into(),
            })?;
        let port = parsed.port_or_known_default().unwrap_or(80);

        if is_cloud_metadata_hostname(&host) {
            return Err(SecurityBlockReason::BlockedCloudMetadata { target: host });
        }

        if is_loopback_hostname(&host) {
            if self.blocked_local_ports.is_blocked(port) {
                return Err(SecurityBlockReason::BlockedHostControlPort { port });
            }
            return Ok(parsed);
        }

        if let Ok(ip) = parse_host_ip(&host) {
            self.validate_resolved_ip(&host, port, ip)?;
        }

        Ok(parsed)
    }

    /// Synchronous L3 guard for direct human-initiated navigation in the native browser UI.
    ///
    /// Preserves all hard L3 boundaries (only `http`/`https`/`about:blank`, blocks cloud
    /// metadata / link-local / unspecified addresses and host control-plane ports such as 47600,
    /// LS, MCP, and CDP), while permitting the user to browse their own LAN/intranet or use
    /// proxy/TUN DNS ranges (`100.64.0.0/10`, `198.18.0.0/15`, RFC1918).
    /// AI MCP tool navigation MUST continue calling `validate_navigation_url_with_dns`.
    pub fn validate_user_navigation_url(&self, raw_url: &str) -> Result<Url, SecurityBlockReason> {
        let trimmed = raw_url.trim();
        if trimmed.eq_ignore_ascii_case("about:blank") {
            return Url::parse("about:blank").map_err(|e| SecurityBlockReason::InvalidUrl {
                message: e.to_string(),
            });
        }
        let parsed = Url::parse(trimmed).map_err(|e| SecurityBlockReason::InvalidUrl {
            message: e.to_string(),
        })?;
        let scheme = parsed.scheme().to_ascii_lowercase();
        if !matches!(scheme.as_str(), "http" | "https") {
            return Err(SecurityBlockReason::BlockedScheme { scheme });
        }
        let host = parsed
            .host_str()
            .map(normalize_host_token)
            .filter(|h| !h.is_empty())
            .ok_or_else(|| SecurityBlockReason::InvalidUrl {
                message: "URL 缺少主机名。".into(),
            })?;
        let port = parsed.port_or_known_default().unwrap_or(80);

        if is_cloud_metadata_hostname(&host) {
            return Err(SecurityBlockReason::BlockedCloudMetadata { target: host });
        }

        if is_loopback_hostname(&host) {
            if self.blocked_local_ports.is_blocked(port) {
                return Err(SecurityBlockReason::BlockedHostControlPort { port });
            }
            return Ok(parsed);
        }

        if let Ok(ip) = parse_host_ip(&host) {
            let canonical = canonicalize_ip(ip);
            match canonical {
                IpAddr::V4(v4) => {
                    if is_blocked_metadata_or_unspecified_v4(v4) {
                        return Err(SecurityBlockReason::BlockedCloudMetadata {
                            target: v4.to_string(),
                        });
                    }
                    if v4.is_loopback() && self.blocked_local_ports.is_blocked(port) {
                        return Err(SecurityBlockReason::BlockedHostControlPort { port });
                    }
                }
                IpAddr::V6(v6) => {
                    if is_blocked_metadata_or_unspecified_v6(v6) {
                        return Err(SecurityBlockReason::BlockedCloudMetadata {
                            target: v6.to_string(),
                        });
                    }
                    if v6.is_loopback() && self.blocked_local_ports.is_blocked(port) {
                        return Err(SecurityBlockReason::BlockedHostControlPort { port });
                    }
                }
            }
        }

        Ok(parsed)
    }

    /// Full L3 check including DNS resolution of every returned A/AAAA record to stop
    /// DNS rebinding and 302 redirects to internal/metadata IPs.
    pub async fn validate_navigation_url_with_dns(
        &self,
        raw_url: &str,
        resolver: &dyn HostDnsResolver,
    ) -> Result<Url, SecurityBlockReason> {
        let parsed = self.validate_navigation_url(raw_url)?;
        if parsed.scheme().eq_ignore_ascii_case("about") {
            return Ok(parsed);
        }
        let host = parsed
            .host_str()
            .map(normalize_host_token)
            .unwrap_or_default();
        let port = parsed.port_or_known_default().unwrap_or(80);

        if is_loopback_hostname(&host) || parse_host_ip(&host).is_ok() {
            return Ok(parsed);
        }

        let ips = resolver.resolve(host.clone(), port).await.map_err(|err| {
            SecurityBlockReason::DnsResolutionFailed {
                host: host.clone(),
                message: err.to_string(),
            }
        })?;

        for ip in ips {
            self.validate_resolved_ip(&host, port, ip)?;
        }

        Ok(parsed)
    }

    /// Validates a single resolved IP address against L3 metadata, loopback control port,
    /// and private-network rules.
    pub fn validate_resolved_ip(
        &self,
        host: &str,
        port: u16,
        ip: IpAddr,
    ) -> Result<(), SecurityBlockReason> {
        let canonical = canonicalize_ip(ip);
        match canonical {
            IpAddr::V4(v4) => {
                if is_blocked_metadata_or_unspecified_v4(v4) {
                    return Err(SecurityBlockReason::BlockedCloudMetadata {
                        target: v4.to_string(),
                    });
                }
                if v4.is_loopback() {
                    if self.blocked_local_ports.is_blocked(port) {
                        return Err(SecurityBlockReason::BlockedHostControlPort { port });
                    }
                    // Block DNS rebinding from an external hostname to 127.0.0.1 unless explicitly localhost
                    if !is_loopback_hostname(host) && parse_host_ip(host).is_err() {
                        return Err(SecurityBlockReason::PrivateNetworkRequiresAllowlist {
                            host: host.to_owned(),
                            ip: v4.to_string(),
                        });
                    }
                    return Ok(());
                }
                if is_private_v4(v4) {
                    if self.is_private_host_allowed(host)
                        || self.is_private_host_allowed(&v4.to_string())
                    {
                        return Ok(());
                    }
                    return Err(SecurityBlockReason::PrivateNetworkRequiresAllowlist {
                        host: host.to_owned(),
                        ip: v4.to_string(),
                    });
                }
                Ok(())
            }
            IpAddr::V6(v6) => {
                if is_blocked_metadata_or_unspecified_v6(v6) {
                    return Err(SecurityBlockReason::BlockedCloudMetadata {
                        target: v6.to_string(),
                    });
                }
                if v6.is_loopback() {
                    if self.blocked_local_ports.is_blocked(port) {
                        return Err(SecurityBlockReason::BlockedHostControlPort { port });
                    }
                    if !is_loopback_hostname(host) && parse_host_ip(host).is_err() {
                        return Err(SecurityBlockReason::PrivateNetworkRequiresAllowlist {
                            host: host.to_owned(),
                            ip: v6.to_string(),
                        });
                    }
                    return Ok(());
                }
                if is_private_v6(v6) {
                    if self.is_private_host_allowed(host)
                        || self.is_private_host_allowed(&v6.to_string())
                    {
                        return Ok(());
                    }
                    return Err(SecurityBlockReason::PrivateNetworkRequiresAllowlist {
                        host: host.to_owned(),
                        ip: v6.to_string(),
                    });
                }
                Ok(())
            }
        }
    }
}

fn normalize_host_token(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn parse_host_ip(host: &str) -> Result<IpAddr, std::net::AddrParseError> {
    normalize_host_token(host).parse::<IpAddr>()
}

fn canonicalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            // RFC 4291 IPv4-mapped IPv6 (::ffff:a.b.c.d)
            if seg[0] == 0 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0 && seg[4] == 0 && seg[5] == 0xffff {
                let hi = seg[6].to_be_bytes();
                let lo = seg[7].to_be_bytes();
                return IpAddr::V4(Ipv4Addr::new(hi[0], hi[1], lo[0], lo[1]));
            }
            IpAddr::V6(v6)
        }
        v4 => v4,
    }
}

fn is_loopback_hostname(host: &str) -> bool {
    let norm = normalize_host_token(host);
    norm == "localhost" || norm.ends_with(".localhost")
}

fn is_cloud_metadata_hostname(host: &str) -> bool {
    let norm = normalize_host_token(host);
    matches!(
        norm.as_str(),
        "metadata.google.internal"
            | "metadata.goog"
            | "metadata"
            | "instance-data"
            | "instance-data.ec2.internal"
    )
}

fn is_blocked_metadata_or_unspecified_v4(v4: Ipv4Addr) -> bool {
    let oct = v4.octets();
    // 0.0.0.0/8 (unspecified / current network)
    if oct[0] == 0 {
        return true;
    }
    // 169.254.0.0/16 (AWS/GCP/Azure link-local & cloud metadata)
    if v4.is_link_local() {
        return true;
    }
    // Alibaba Cloud metadata 100.100.100.200
    if oct == [100, 100, 100, 200] {
        return true;
    }
    // Multicast / broadcast
    v4.is_multicast() || v4.is_broadcast()
}

fn is_private_v4(v4: Ipv4Addr) -> bool {
    let oct = v4.octets();
    // RFC 1918: 10/8, 172.16/12, 192.168/16
    if v4.is_private() {
        return true;
    }
    // RFC 6598 CGNAT: 100.64.0.0/10
    oct[0] == 100 && (oct[1] & 0b1100_0000) == 64
}

fn is_blocked_metadata_or_unspecified_v6(v6: Ipv6Addr) -> bool {
    if v6.is_unspecified() || v6.is_multicast() {
        return true;
    }
    // Link-local fe80::/10
    let seg0 = v6.segments()[0];
    (seg0 & 0xffc0) == 0xfe80
}

fn is_private_v6(v6: Ipv6Addr) -> bool {
    // Unique local fc00::/7
    (v6.segments()[0] & 0xfe00) == 0xfc00
}

/// Identifies high-sensitivity external domains (payments, cloud consoles, auth/banking portals)
/// so UI/approval cards can display extra warnings and block auto-submission.
pub fn sensitive_domain_category(host: &str) -> Option<&'static str> {
    let norm = normalize_host_token(host);
    if norm.is_empty() {
        return None;
    }
    const PAYMENT_SUFFIXES: &[&str] = &[
        "alipay.com",
        "paypal.com",
        "stripe.com",
        "pay.weixin.qq.com",
        "tenpay.com",
        "unionpay.com",
    ];
    const CLOUD_CONSOLE_SUFFIXES: &[&str] = &[
        "console.aws.amazon.com",
        "console.cloud.google.com",
        "portal.azure.com",
        "console.aliyun.com",
        "console.cloud.tencent.com",
        "dash.cloudflare.com",
    ];
    const ACCOUNT_SECURITY_SUFFIXES: &[&str] = &[
        "accounts.google.com",
        "login.microsoftonline.com",
        "appleid.apple.com",
        "id.apple.com",
    ];

    let matches_suffix = |list: &[&str]| -> bool {
        list.iter()
            .any(|s| norm == *s || norm.ends_with(&format!(".{s}")))
    };

    if matches_suffix(PAYMENT_SUFFIXES) {
        Some("payment")
    } else if matches_suffix(CLOUD_CONSOLE_SUFFIXES) {
        Some("cloud_console")
    } else if matches_suffix(ACCOUNT_SECURITY_SUFFIXES) {
        Some("account_auth")
    } else if norm.contains("bank") && !norm.ends_with(".localhost") {
        Some("banking")
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Sensitive header / secret text redaction & UTF-8 safe truncation
// ---------------------------------------------------------------------------

const SENSITIVE_HEADER_KEYS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-access-token",
    "x-csrf-token",
    "x-xsrf-token",
    "x-codeium-csrf-token",
];

pub fn is_sensitive_header(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    SENSITIVE_HEADER_KEYS.contains(&lower.as_str())
        || lower.contains("secret")
        || lower.contains("token")
        || lower.contains("password")
}

pub fn redact_headers(headers: &HashMap<String, String>) -> HashMap<String, String> {
    headers
        .iter()
        .map(|(k, v)| {
            if is_sensitive_header(k) {
                (k.clone(), "[REDACTED]".to_owned())
            } else {
                (k.clone(), v.clone())
            }
        })
        .collect()
}

/// Redacts inline Bearer credentials and URL userinfo from diagnostic/MCP text outputs.
pub fn redact_secret_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while !rest.is_empty() {
        let lower = rest.to_ascii_lowercase();
        if let Some(pos) = lower.find("bearer ") {
            out.push_str(&rest[..pos + 7]);
            let after = &rest[pos + 7..];
            let tok_len = after
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | '}' | ';'))
                .unwrap_or(after.len());
            if tok_len >= 8 {
                out.push_str("[REDACTED]");
            } else {
                out.push_str(&after[..tok_len]);
            }
            rest = &after[tok_len..];
        } else {
            out.push_str(rest);
            break;
        }
    }
    out
}

/// Truncates `text` to at most `max_bytes` along a valid UTF-8 character boundary.
pub fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut truncated = text[..end].to_owned();
    truncated.push_str("...[truncated]");
    truncated
}

// ---------------------------------------------------------------------------
// Human-Always-Wins Takeover Lock (Decision 1)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum BrowserControlState {
    Idle,
    #[serde(rename_all = "camelCase")]
    AiControlling {
        cascade_id: String,
        op_id: String,
        tool_name: String,
        since_ms: u64,
    },
    #[serde(rename_all = "camelCase")]
    HumanTakeover {
        owner_client_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        since_ms: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserControlStatusView {
    pub tab_id: String,
    pub control: BrowserControlState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlLockError {
    HumanTakeover {
        code: &'static str,
        tab_id: String,
        message: String,
    },
}

impl ControlLockError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::HumanTakeover { code, .. } => code,
        }
    }
}

impl std::fmt::Display for ControlLockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HumanTakeover { code, message, .. } => write!(f, "{code}: {message}"),
        }
    }
}

impl std::error::Error for ControlLockError {}

struct TabControlEntry {
    state: BrowserControlState,
    active_ops: HashMap<String, watch::Sender<bool>>,
    ai_lease_until_ms: Option<u64>,
    ai_lease_gen: u64,
}

impl Default for TabControlEntry {
    fn default() -> Self {
        Self {
            state: BrowserControlState::Idle,
            active_ops: HashMap::new(),
            ai_lease_until_ms: None,
            ai_lease_gen: 0,
        }
    }
}

impl TabControlEntry {
    fn is_ai_lease_expired(&self, now_ms: u64) -> bool {
        self.active_ops.is_empty()
            && matches!(self.state, BrowserControlState::AiControlling { .. })
            && self.ai_lease_until_ms.is_some_and(|until| now_ms >= until)
    }

    fn clear_ai_lease_to_idle(&mut self) {
        self.state = BrowserControlState::Idle;
        self.ai_lease_until_ms = None;
        self.ai_lease_gen = self.ai_lease_gen.wrapping_add(1);
    }
}

/// Guard returned to an AI MCP tool call. Dropping it automatically releases the AI slot
/// (without disturbing a `HumanTakeover` state if the user preempted the tab mid-flight).
pub struct AiActionGuard {
    lock: BrowserControlLock,
    tab_id: String,
    op_id: String,
    cancel_rx: watch::Receiver<bool>,
}

impl AiActionGuard {
    pub fn op_id(&self) -> &str {
        &self.op_id
    }

    /// Returns a watch receiver that flips to `true` immediately (< 10ms) when the user
    /// preempts the tab. MCP tools should `tokio::select!` on `cancelled()` during CDP calls.
    pub fn cancel_receiver(&self) -> watch::Receiver<bool> {
        self.cancel_rx.clone()
    }

    pub fn is_preempted(&self) -> bool {
        *self.cancel_rx.borrow()
    }
}

impl Drop for AiActionGuard {
    fn drop(&mut self) {
        self.lock.finish_ai_action(&self.tab_id, &self.op_id);
    }
}

/// Per-tab Human-Always-Wins control lock.
///
/// Decision 1 enforcement:
/// While a tab is in `HumanTakeover`, ALL AI actions — L0 read-only observation (screenshots,
/// DOM snapshots, console/network reads), L1 interaction, and L2 `browser_eval` — are blocked
/// with `ERR_HUMAN_TAKEOVER` until the user explicitly calls `release_human_takeover`.
#[derive(Clone)]
pub struct BrowserControlLock {
    tabs: Arc<RwLock<HashMap<String, TabControlEntry>>>,
    events_tx: broadcast::Sender<BrowserControlStatusView>,
    ai_lease_ttl_ms: u64,
}

impl Default for BrowserControlLock {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserControlLock {
    pub fn new() -> Self {
        Self::with_ai_lease_ttl_ms(AI_LEASE_TTL_MS)
    }

    pub fn with_ai_lease_ttl_ms(ai_lease_ttl_ms: u64) -> Self {
        let (events_tx, _) = broadcast::channel(64);
        Self {
            tabs: Arc::new(RwLock::new(HashMap::new())),
            events_tx,
            ai_lease_ttl_ms,
        }
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<BrowserControlStatusView> {
        self.events_tx.subscribe()
    }

    pub fn status(&self, tab_id: &str) -> BrowserControlStatusView {
        let now = now_epoch_ms();
        let fast_check = self.tabs.read().ok().and_then(|map| {
            map.get(tab_id)
                .map(|e| (e.is_ai_lease_expired(now), e.state.clone()))
        });
        match fast_check {
            None => BrowserControlStatusView {
                tab_id: tab_id.to_owned(),
                control: BrowserControlState::Idle,
            },
            Some((false, state)) => BrowserControlStatusView {
                tab_id: tab_id.to_owned(),
                control: state,
            },
            Some((true, _)) => {
                let (state, expired_view) = {
                    let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
                    match map.get_mut(tab_id) {
                        Some(entry) if entry.is_ai_lease_expired(now_epoch_ms()) => {
                            entry.clear_ai_lease_to_idle();
                            let view = BrowserControlStatusView {
                                tab_id: tab_id.to_owned(),
                                control: BrowserControlState::Idle,
                            };
                            (BrowserControlState::Idle, Some(view))
                        }
                        Some(entry) => (entry.state.clone(), None),
                        None => (BrowserControlState::Idle, None),
                    }
                };
                if let Some(view) = expired_view {
                    let _ = self.events_tx.send(view);
                }
                BrowserControlStatusView {
                    tab_id: tab_id.to_owned(),
                    control: state,
                }
            }
        }
    }

    pub fn is_human_takeover(&self, tab_id: &str) -> bool {
        matches!(
            self.status(tab_id).control,
            BrowserControlState::HumanTakeover { .. }
        )
    }

    /// Returns the first tab ID currently held under `HumanTakeover`, if any.
    pub fn any_human_takeover(&self) -> Option<String> {
        let map = self.tabs.read().ok()?;
        map.iter().find_map(|(tab_id, entry)| {
            matches!(entry.state, BrowserControlState::HumanTakeover { .. })
                .then(|| tab_id.clone())
        })
    }

    pub fn is_ai_controlling(&self, tab_id: &str) -> bool {
        matches!(
            self.status(tab_id).control,
            BrowserControlState::AiControlling { .. }
        )
    }

    /// Attempts to start an AI MCP action on `tab_id`.
    /// Rejects L0, L1, and L2 alike whenever `HumanTakeover` is active (Decision 1).
    pub fn begin_ai_action(
        &self,
        tab_id: &str,
        cascade_id: impl Into<String>,
        tool_name: impl Into<String>,
        _tier: BrowserToolRiskTier,
    ) -> Result<AiActionGuard, ControlLockError> {
        let op_id = Uuid::new_v4().to_string();
        let cascade_id = cascade_id.into();
        let tool_name = tool_name.into();
        let (cancel_tx, cancel_rx) = watch::channel(false);

        let view = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let entry = map.entry(tab_id.to_owned()).or_default();
            if matches!(entry.state, BrowserControlState::HumanTakeover { .. }) {
                return Err(ControlLockError::HumanTakeover {
                    code: ERR_HUMAN_TAKEOVER,
                    tab_id: tab_id.to_owned(),
                    message: "用户已手动接管浏览器，当前暂停所有 AI 浏览器读取与操作，请等待用户点击「交还 AI」。"
                        .to_owned(),
                });
            }
            entry.active_ops.insert(op_id.clone(), cancel_tx);
            entry.ai_lease_until_ms = None;
            entry.ai_lease_gen = entry.ai_lease_gen.wrapping_add(1);
            entry.state = BrowserControlState::AiControlling {
                cascade_id,
                op_id: op_id.clone(),
                tool_name,
                since_ms: now_epoch_ms(),
            };
            BrowserControlStatusView {
                tab_id: tab_id.to_owned(),
                control: entry.state.clone(),
            }
        };

        let _ = self.events_tx.send(view);
        Ok(AiActionGuard {
            lock: self.clone(),
            tab_id: tab_id.to_owned(),
            op_id,
            cancel_rx,
        })
    }

    /// Atomically preempts any in-flight AI action (or active AI lease) and switches the tab to `HumanTakeover`.
    pub fn preempt_by_human(
        &self,
        tab_id: &str,
        owner_client_id: impl Into<String>,
        reason: Option<String>,
    ) -> BrowserControlStatusView {
        let owner = owner_client_id.into();
        let view = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let entry = map.entry(tab_id.to_owned()).or_default();
            for (_, tx) in entry.active_ops.drain() {
                let _ = tx.send(true);
            }
            entry.ai_lease_until_ms = None;
            entry.ai_lease_gen = entry.ai_lease_gen.wrapping_add(1);
            entry.state = BrowserControlState::HumanTakeover {
                owner_client_id: owner,
                reason,
                since_ms: now_epoch_ms(),
            };
            BrowserControlStatusView {
                tab_id: tab_id.to_owned(),
                control: entry.state.clone(),
            }
        };
        let _ = self.events_tx.send(view.clone());
        view
    }

    /// Called on user canvas/navigation input: if AI is currently controlling the tab
    /// (including within an active AI control lease window), atomically preempts AI and enters
    /// `HumanTakeover`. Returns `Some(view)` if preemption fired.
    pub fn auto_preempt_if_ai_controlling(
        &self,
        tab_id: &str,
        owner_client_id: impl Into<String>,
    ) -> Option<BrowserControlStatusView> {
        let owner = owner_client_id.into();
        let now = now_epoch_ms();
        let (preempted_view, expired_idle_view) = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let entry = map.get_mut(tab_id)?;
            if !matches!(entry.state, BrowserControlState::AiControlling { .. }) {
                return None;
            }
            if entry.is_ai_lease_expired(now) {
                entry.clear_ai_lease_to_idle();
                (
                    None,
                    Some(BrowserControlStatusView {
                        tab_id: tab_id.to_owned(),
                        control: BrowserControlState::Idle,
                    }),
                )
            } else {
                for (_, tx) in entry.active_ops.drain() {
                    let _ = tx.send(true);
                }
                entry.ai_lease_until_ms = None;
                entry.ai_lease_gen = entry.ai_lease_gen.wrapping_add(1);
                entry.state = BrowserControlState::HumanTakeover {
                    owner_client_id: owner,
                    reason: Some("user_input".to_owned()),
                    since_ms: now,
                };
                (
                    Some(BrowserControlStatusView {
                        tab_id: tab_id.to_owned(),
                        control: entry.state.clone(),
                    }),
                    None,
                )
            }
        };

        if let Some(idle) = expired_idle_view {
            let _ = self.events_tx.send(idle);
            return None;
        }
        if let Some(view) = preempted_view {
            let _ = self.events_tx.send(view.clone());
            return Some(view);
        }
        None
    }

    /// Explicitly hands control back from `HumanTakeover` to `Idle`.
    pub fn release_human_takeover(&self, tab_id: &str) -> BrowserControlStatusView {
        let view = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let entry = map.entry(tab_id.to_owned()).or_default();
            if matches!(entry.state, BrowserControlState::HumanTakeover { .. }) {
                entry.clear_ai_lease_to_idle();
            }
            BrowserControlStatusView {
                tab_id: tab_id.to_owned(),
                control: entry.state.clone(),
            }
        };
        let _ = self.events_tx.send(view.clone());
        view
    }

    /// Batch-releases `HumanTakeover` locks for the specified tab IDs back to `Idle`, emitting
    /// an event for each tab that transitioned and returning the number of released tabs.
    pub fn release_human_takeovers(&self, tab_ids: &[String]) -> usize {
        if tab_ids.is_empty() {
            return 0;
        }
        let mut seen = HashSet::with_capacity(tab_ids.len());
        let views: Vec<BrowserControlStatusView> = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let mut released = Vec::new();
            for tab_id in tab_ids {
                if !seen.insert(tab_id.as_str()) {
                    continue;
                }
                if let Some(entry) = map.get_mut(tab_id)
                    && matches!(entry.state, BrowserControlState::HumanTakeover { .. })
                {
                    entry.clear_ai_lease_to_idle();
                    released.push(BrowserControlStatusView {
                        tab_id: tab_id.clone(),
                        control: BrowserControlState::Idle,
                    });
                }
            }
            released
        };
        let count = views.len();
        for view in views {
            let _ = self.events_tx.send(view);
        }
        count
    }

    /// Immediately ends an active AI control lease (when no in-flight AI op remains) and restores
    /// `Idle`, emitting a status event. Never disturbs `HumanTakeover` or in-flight AI actions.
    pub fn end_ai_lease(&self, tab_id: &str) -> bool {
        let maybe_view = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            map.get_mut(tab_id).and_then(|entry| {
                if entry.active_ops.is_empty()
                    && matches!(entry.state, BrowserControlState::AiControlling { .. })
                {
                    entry.clear_ai_lease_to_idle();
                    Some(BrowserControlStatusView {
                        tab_id: tab_id.to_owned(),
                        control: BrowserControlState::Idle,
                    })
                } else {
                    None
                }
            })
        };
        if let Some(view) = maybe_view {
            let _ = self.events_tx.send(view);
            true
        } else {
            false
        }
    }

    /// Batch-ends active AI control leases across `tab_ids`, returning how many transitioned to `Idle`.
    pub fn end_ai_leases(&self, tab_ids: &[String]) -> usize {
        if tab_ids.is_empty() {
            return 0;
        }
        let mut seen = HashSet::with_capacity(tab_ids.len());
        let views: Vec<BrowserControlStatusView> = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let mut ended = Vec::new();
            for tab_id in tab_ids {
                if !seen.insert(tab_id.as_str()) {
                    continue;
                }
                if let Some(entry) = map.get_mut(tab_id)
                    && entry.active_ops.is_empty()
                    && matches!(entry.state, BrowserControlState::AiControlling { .. })
                {
                    entry.clear_ai_lease_to_idle();
                    ended.push(BrowserControlStatusView {
                        tab_id: tab_id.clone(),
                        control: BrowserControlState::Idle,
                    });
                }
            }
            ended
        };
        let count = views.len();
        for view in views {
            let _ = self.events_tx.send(view);
        }
        count
    }

    pub fn remove_tab(&self, tab_id: &str) {
        if let Ok(mut map) = self.tabs.write()
            && let Some(mut entry) = map.remove(tab_id)
        {
            for (_, tx) in entry.active_ops.drain() {
                let _ = tx.send(true);
            }
        }
    }

    fn expire_ai_lease_if_unchanged(&self, tab_id: &str, expected_gen: u64) {
        let maybe_view = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            map.get_mut(tab_id).and_then(|entry| {
                if entry.active_ops.is_empty()
                    && matches!(entry.state, BrowserControlState::AiControlling { .. })
                    && entry.ai_lease_gen == expected_gen
                    && entry.ai_lease_until_ms.is_some()
                {
                    entry.clear_ai_lease_to_idle();
                    Some(BrowserControlStatusView {
                        tab_id: tab_id.to_owned(),
                        control: BrowserControlState::Idle,
                    })
                } else {
                    None
                }
            })
        };
        if let Some(view) = maybe_view {
            let _ = self.events_tx.send(view);
        }
    }

    fn finish_ai_action(&self, tab_id: &str, op_id: &str) {
        let (immediate_idle, scheduled_lease_gen) = {
            let mut map = self.tabs.write().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = map.get_mut(tab_id) else {
                return;
            };
            entry.active_ops.remove(op_id);
            if entry.active_ops.is_empty()
                && matches!(entry.state, BrowserControlState::AiControlling { .. })
            {
                if self.ai_lease_ttl_ms == 0 {
                    entry.clear_ai_lease_to_idle();
                    (
                        Some(BrowserControlStatusView {
                            tab_id: tab_id.to_owned(),
                            control: BrowserControlState::Idle,
                        }),
                        None,
                    )
                } else {
                    entry.ai_lease_until_ms =
                        Some(now_epoch_ms().saturating_add(self.ai_lease_ttl_ms));
                    entry.ai_lease_gen = entry.ai_lease_gen.wrapping_add(1);
                    (None, Some(entry.ai_lease_gen))
                }
            } else {
                (None, None)
            }
        };

        if let Some(view) = immediate_idle {
            let _ = self.events_tx.send(view);
            return;
        }
        if let Some(lease_gen) = scheduled_lease_gen
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let lock = self.clone();
            let tab_id_owned = tab_id.to_owned();
            let ttl = std::time::Duration::from_millis(self.ai_lease_ttl_ms);
            handle.spawn(async move {
                tokio::time::sleep(ttl).await;
                lock.expire_ai_lease_if_unchanged(&tab_id_owned, lease_gen);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockDns {
        records: HashMap<String, Vec<IpAddr>>,
    }

    impl HostDnsResolver for MockDns {
        fn resolve(
            &self,
            host: String,
            _port: u16,
        ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>> {
            let res = self.records.get(&host).cloned();
            Box::pin(async move {
                res.ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "NXDOMAIN"))
            })
        }
    }

    #[test]
    fn blocks_dangerous_schemes_metadata_and_host_control_ports() {
        let ports = BlockedLocalPorts::new();
        ports.block_port(51234); // simulated MCP port
        let guard = BrowserSecurityGuard::new(ports);

        // Dangerous schemes blocked
        for bad in [
            "file:///etc/passwd",
            "chrome://settings",
            "chrome-extension://abcdef/popup.html",
            "devtools://devtools/bundled/inspector.html",
            "view-source:https://example.com",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
        ] {
            assert!(
                matches!(
                    guard.validate_navigation_url(bad),
                    Err(SecurityBlockReason::BlockedScheme { .. })
                ),
                "Expected BlockedScheme for {bad}"
            );
        }

        // Cloud metadata & IPv4-mapped IPv6 bypass attempts blocked
        for meta in [
            "http://169.254.169.254/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://100.100.100.200/latest/meta-data/",
            "http://[fe80::1]/",
            "http://0.0.0.0:8080/",
        ] {
            assert!(
                matches!(
                    guard.validate_navigation_url(meta),
                    Err(SecurityBlockReason::BlockedCloudMetadata { .. })
                ),
                "Expected BlockedCloudMetadata for {meta}"
            );
        }

        // Host control-plane ports blocked on localhost / 127.0.0.1 / ::1 / IPv4-mapped
        for ctrl in [
            "http://localhost:47600/",
            "https://127.0.0.1:47600/ws",
            "http://[::1]:51234/mcp",
            "http://[::ffff:127.0.0.1]:51234/mcp",
            "http://app.localhost:51234/",
        ] {
            assert!(
                matches!(
                    guard.validate_navigation_url(ctrl),
                    Err(SecurityBlockReason::BlockedHostControlPort { .. })
                ),
                "Expected BlockedHostControlPort for {ctrl}"
            );
        }

        // Normal local dev ports and public HTTPS allowed
        assert!(guard.validate_navigation_url("http://localhost:5173/").is_ok());
        assert!(guard.validate_navigation_url("http://127.0.0.1:3000/api").is_ok());
        assert!(guard.validate_navigation_url("https://example.com/docs").is_ok());
        assert!(guard.validate_navigation_url("about:blank").is_ok());

        // Private LAN IP blocked until explicitly allowlisted
        assert!(matches!(
            guard.validate_navigation_url("http://192.168.1.50:8080/"),
            Err(SecurityBlockReason::PrivateNetworkRequiresAllowlist { .. })
        ));
        guard.allow_private_host("192.168.1.50");
        assert!(guard.validate_navigation_url("http://192.168.1.50:8080/").is_ok());
    }

    #[tokio::test]
    async fn blocks_dns_rebinding_to_metadata_private_or_loopback() {
        let ports = BlockedLocalPorts::new();
        ports.block_port(52000);
        let guard = BrowserSecurityGuard::new(ports);

        let dns = MockDns {
            records: HashMap::from([
                (
                    "rebind-meta.evil.test".into(),
                    vec![IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254))],
                ),
                (
                    "rebind-lan.evil.test".into(),
                    vec![IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))],
                ),
                (
                    "rebind-loop.evil.test".into(),
                    vec![IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))],
                ),
                (
                    "public.example.test".into(),
                    vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))],
                ),
            ]),
        };

        assert!(matches!(
            guard
                .validate_navigation_url_with_dns("http://rebind-meta.evil.test/", &dns)
                .await,
            Err(SecurityBlockReason::BlockedCloudMetadata { .. })
        ));
        assert!(matches!(
            guard
                .validate_navigation_url_with_dns("http://rebind-lan.evil.test/", &dns)
                .await,
            Err(SecurityBlockReason::PrivateNetworkRequiresAllowlist { .. })
        ));
        assert!(matches!(
            guard
                .validate_navigation_url_with_dns("http://rebind-loop.evil.test:52000/", &dns)
                .await,
            Err(SecurityBlockReason::BlockedHostControlPort { port: 52000 })
        ));
        assert!(matches!(
            guard
                .validate_navigation_url_with_dns("http://rebind-loop.evil.test:3000/", &dns)
                .await,
            Err(SecurityBlockReason::PrivateNetworkRequiresAllowlist { .. })
        ));
        assert!(
            guard
                .validate_navigation_url_with_dns("https://public.example.test/", &dns)
                .await
                .is_ok()
        );
    }

    #[test]
    fn decision1_human_takeover_preempts_ai_and_blocks_l0_l1_l2_until_released() {
        let lock = BrowserControlLock::new();
        let mut ev_rx = lock.subscribe_events();

        let ai_guard = lock
            .begin_ai_action("tab-1", "cascade-a", "browser_click", BrowserToolRiskTier::L1Interact)
            .expect("AI action starts");
        let cancel_rx = ai_guard.cancel_receiver();
        assert!(!*cancel_rx.borrow());
        assert!(lock.is_ai_controlling("tab-1"));

        // Human preempts tab -> in-flight AI cancel channel flips immediately
        let view = lock.preempt_by_human("tab-1", "local-desktop", Some("typing_password".into()));
        assert!(matches!(view.control, BrowserControlState::HumanTakeover { .. }));
        assert!(*cancel_rx.borrow(), "in-flight AI must be cancelled immediately");

        // Dropping old AI guard must NOT clear HumanTakeover
        drop(ai_guard);
        assert!(lock.is_human_takeover("tab-1"));

        // Decision 1: L0, L1, and L2 ALL rejected with ERR_HUMAN_TAKEOVER
        for (tool, tier) in [
            ("browser_screenshot", BrowserToolRiskTier::L0ReadOnly),
            ("browser_snapshot", BrowserToolRiskTier::L0ReadOnly),
            ("browser_click", BrowserToolRiskTier::L1Interact),
            ("browser_eval", BrowserToolRiskTier::L2CodeExec),
        ] {
            let err = lock
                .begin_ai_action("tab-1", "cascade-a", tool, tier)
                .err()
                .expect("must reject during HumanTakeover");
            assert_eq!(err.code(), ERR_HUMAN_TAKEOVER);
        }

        // Explicit human release restores Idle and allows AI again
        let released = lock.release_human_takeover("tab-1");
        assert_eq!(released.control, BrowserControlState::Idle);
        assert!(
            lock.begin_ai_action("tab-1", "cascade-a", "browser_state", BrowserToolRiskTier::L0ReadOnly)
                .is_ok()
        );

        // Verify broadcast events emitted
        assert!(ev_rx.try_recv().is_ok());
    }

    #[test]
    fn redacts_headers_bearer_tokens_and_truncates_utf8_safely() {
        let mut headers = HashMap::new();
        headers.insert("Authorization".into(), "Bearer secret_token_12345".into());
        headers.insert("Cookie".into(), "sid=abc".into());
        headers.insert("Content-Type".into(), "application/json".into());
        let redacted = redact_headers(&headers);
        assert_eq!(redacted["Authorization"], "[REDACTED]");
        assert_eq!(redacted["Cookie"], "[REDACTED]");
        assert_eq!(redacted["Content-Type"], "application/json");

        assert_eq!(
            redact_secret_text("Header Authorization: Bearer abcdef1234567890 ok"),
            "Header Authorization: Bearer [REDACTED] ok"
        );
        assert_eq!(truncate_utf8("你好世界", 6), "你好...[truncated]");
        assert_eq!(sensitive_domain_category("console.aws.amazon.com"), Some("cloud_console"));
        assert_eq!(sensitive_domain_category("alipay.com"), Some("payment"));
    }

    #[test]
    fn ai_lease_stays_active_without_tokio_runtime_and_lazily_expires_on_read() {
        // Pure synchronous test (no Tokio runtime): finish_ai_action must NEVER panic.
        let lock = BrowserControlLock::with_ai_lease_ttl_ms(60);
        let mut rx = lock.subscribe_events();

        let guard = lock
            .begin_ai_action(
                "tab-sync",
                "cascade-1",
                "browser_navigate",
                BrowserToolRiskTier::L1Interact,
            )
            .unwrap();
        let start_ev = rx.try_recv().unwrap();
        assert!(matches!(
            start_ev.control,
            BrowserControlState::AiControlling { .. }
        ));

        // Dropping the last active op enters lease window instead of clearing immediately
        drop(guard);
        assert!(lock.is_ai_controlling("tab-sync"));
        assert!(
            rx.try_recv().is_err(),
            "Idle must not be emitted immediately when lease starts"
        );

        // Wait past lease TTL and verify lazy expiration on status()/is_ai_controlling()
        std::thread::sleep(std::time::Duration::from_millis(85));
        assert!(!lock.is_ai_controlling("tab-sync"));
        assert_eq!(lock.status("tab-sync").control, BrowserControlState::Idle);
        let idle_ev = rx.try_recv().unwrap();
        assert_eq!(idle_ev.tab_id, "tab-sync");
        assert_eq!(idle_ev.control, BrowserControlState::Idle);
    }

    #[tokio::test]
    async fn ai_lease_timer_expires_and_preemption_or_explicit_end_works() {
        let lock = BrowserControlLock::with_ai_lease_ttl_ms(80);
        let mut rx = lock.subscribe_events();

        // 1. Timer auto-expires to Idle and broadcasts Idle event
        let g1 = lock
            .begin_ai_action("tab-timer", "c1", "browser_click", BrowserToolRiskTier::L1Interact)
            .unwrap();
        let _ = rx.recv().await.unwrap();
        drop(g1);
        assert!(lock.is_ai_controlling("tab-timer"));

        let expired = tokio::time::timeout(std::time::Duration::from_millis(400), rx.recv())
            .await
            .expect("lease timer should fire")
            .unwrap();
        assert_eq!(expired.tab_id, "tab-timer");
        assert_eq!(expired.control, BrowserControlState::Idle);
        assert!(!lock.is_ai_controlling("tab-timer"));

        // 2. Human input during AI lease preempts immediately to HumanTakeover and clears lease
        let g2 = lock
            .begin_ai_action("tab-preempt", "c1", "browser_type", BrowserToolRiskTier::L1Interact)
            .unwrap();
        let _ = rx.recv().await.unwrap();
        drop(g2);
        assert!(lock.is_ai_controlling("tab-preempt"));
        let preempted = lock
            .auto_preempt_if_ai_controlling("tab-preempt", "local-desktop")
            .expect("auto_preempt must fire during AI lease");
        assert!(matches!(
            preempted.control,
            BrowserControlState::HumanTakeover { .. }
        ));
        let _ = rx.recv().await.unwrap();
        // Wait past original lease TTL: HumanTakeover must remain intact
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        assert!(lock.is_human_takeover("tab-preempt"));

        // 3. end_ai_lease & end_ai_leases immediately end lease without touching HumanTakeover or live ops
        let g3 = lock
            .begin_ai_action("tab-end-a", "c1", "browser_state", BrowserToolRiskTier::L0ReadOnly)
            .unwrap();
        let g4 = lock
            .begin_ai_action("tab-end-b", "c1", "browser_state", BrowserToolRiskTier::L0ReadOnly)
            .unwrap();
        let g_live = lock
            .begin_ai_action("tab-live", "c1", "browser_click", BrowserToolRiskTier::L1Interact)
            .unwrap();
        drop(g3);
        drop(g4);
        assert!(lock.end_ai_lease("tab-end-a"));
        assert_eq!(lock.status("tab-end-a").control, BrowserControlState::Idle);
        assert!(!lock.end_ai_lease("tab-end-a")); // already Idle
        assert!(!lock.end_ai_lease("tab-preempt")); // HumanTakeover untouched
        assert!(!lock.end_ai_lease("tab-live")); // active op still running

        let ended_count = lock.end_ai_leases(&[
            "tab-end-b".into(),
            "tab-end-b".into(),
            "tab-preempt".into(),
            "tab-live".into(),
        ]);
        assert_eq!(ended_count, 1);
        assert_eq!(lock.status("tab-end-b").control, BrowserControlState::Idle);
        assert!(lock.is_human_takeover("tab-preempt"));
        assert!(lock.is_ai_controlling("tab-live"));
        drop(g_live);

        // 4. release_human_takeovers batch releases only HumanTakeover tabs and emits events
        lock.preempt_by_human("tab-h2", "remote:c2", Some("click".into()));
        while rx.try_recv().is_ok() {}
        let released = lock.release_human_takeovers(&[
            "tab-preempt".into(),
            "tab-h2".into(),
            "tab-h2".into(),
            "tab-live".into(),
            "tab-missing".into(),
        ]);
        assert_eq!(released, 2);
        assert_eq!(lock.status("tab-preempt").control, BrowserControlState::Idle);
        assert_eq!(lock.status("tab-h2").control, BrowserControlState::Idle);
        assert!(lock.is_ai_controlling("tab-live"));
        let ev1 = rx.try_recv().unwrap();
        let ev2 = rx.try_recv().unwrap();
        assert_eq!(ev1.control, BrowserControlState::Idle);
        assert_eq!(ev2.control, BrowserControlState::Idle);
    }
}
