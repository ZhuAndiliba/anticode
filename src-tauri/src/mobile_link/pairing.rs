//! BaoCode Link v2 identity, pairing offer QR encoding, 12-digit safety code,
//! and atomic 0600 persistence (`mobile_link.json`).

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use iroh::SecretKey;
use qrcode::{QrCode, render::svg};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::fs;
use uuid::Uuid;

pub const LINK_ALPN: &[u8] = b"baocode/link/2";
pub const PAIRING_SCHEME: &str = "baocode";
pub const PAIRING_VERSION: u32 = 2;
pub const DEFAULT_OFFER_TTL_MS: u64 = 10 * 60 * 1000;
pub const DEFAULT_DIRECT_PORT: u16 = 47_500;
pub const DEFAULT_RELAYS: &[&str] = &["https://relay-hk1.baocode.dev"];
pub const DEFAULT_PUSH_ENDPOINT: &str = "https://push.baocode.dev/v1/push";
pub const BAOCODE_WEBSITE_URL: &str = "https://baocode.dev";
pub const BAOCODE_GITHUB_URL: &str = "https://github.com/baocode-dev/baocode";

const SAFETY_CODE_DOMAIN: &[u8] = b"baocode-safety-v2";

/// Restricts external BaoCode links opened from the desktop UI to official HTTPS origins.
pub fn sanitize_baocode_url(raw: Option<&str>) -> String {
    let Some(candidate) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return BAOCODE_WEBSITE_URL.to_owned();
    };
    let Ok(parsed) = url::Url::parse(candidate) else {
        return BAOCODE_WEBSITE_URL.to_owned();
    };
    if parsed.scheme() != "https" {
        return BAOCODE_WEBSITE_URL.to_owned();
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return BAOCODE_WEBSITE_URL.to_owned();
    }
    let Some(host) = parsed.host_str().map(str::to_ascii_lowercase) else {
        return BAOCODE_WEBSITE_URL.to_owned();
    };
    let allowed = match host.as_str() {
        "baocode.dev" | "www.baocode.dev" => true,
        "github.com" | "www.github.com" => {
            let path_lower = parsed.path().to_ascii_lowercase();
            path_lower == "/baocode-dev/baocode"
                || path_lower.starts_with("/baocode-dev/baocode/")
        }
        _ => false,
    };
    if allowed {
        parsed.to_string()
    } else {
        BAOCODE_WEBSITE_URL.to_owned()
    }
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|err| anyhow::anyhow!("CSPRNG failed: {err}"))?;
    Ok(buf)
}

pub fn encode_b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode_b64url(text: &str) -> Result<Vec<u8>> {
    let trimmed = text.trim().trim_end_matches('=');
    if trimmed.is_empty() {
        bail!("Empty base64url input");
    }
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .context("Invalid base64url encoding")
}

pub fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn parse_hex32(text: &str) -> Option<[u8; 32]> {
    let trimmed = text.trim();
    if trimmed.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&trimmed[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

pub fn device_id_of(public_key: &[u8; 32]) -> String {
    hex_lower(public_key)
}

pub fn fingerprint_of(public_key: &[u8; 32]) -> String {
    let digest = Sha256::digest(public_key);
    let mut groups = Vec::with_capacity(8);
    for chunk in digest[..16].as_chunks::<2>().0 {
        groups.push(format!("{:02X}{:02X}", chunk[0], chunk[1]));
    }
    groups.join(" ")
}

/// 4x3-digit pairing safety code, bit-for-bit identical to BaoCode Mobile:
/// `SHA256("baocode-safety-v2" || desktop_pub32 || phone_pub32)` -> first 12 bytes
/// as 4 big-endian 24-bit ints mod 1000, zero-padded to 3 digits each.
pub fn safety_code(desktop_pub: &[u8; 32], phone_pub: &[u8; 32]) -> Vec<String> {
    let mut hasher = Sha256::new();
    hasher.update(SAFETY_CODE_DOMAIN);
    hasher.update(desktop_pub);
    hasher.update(phone_pub);
    let digest = hasher.finalize();

    let mut groups = Vec::with_capacity(4);
    for i in 0..4 {
        let off = i * 3;
        let value =
            ((u32::from(digest[off]) << 16) | (u32::from(digest[off + 1]) << 8) | u32::from(digest[off + 2]))
                % 1000;
        groups.push(format!("{value:03}"));
    }
    groups
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Clone)]
pub struct DesktopIdentity {
    pub secret_seed: [u8; 32],
    pub public_key: [u8; 32],
}

impl DesktopIdentity {
    pub fn generate() -> Result<Self> {
        let seed = random_bytes::<32>()?;
        Ok(Self::from_seed(seed))
    }

    pub fn from_seed(secret_seed: [u8; 32]) -> Self {
        let sk = SecretKey::from_bytes(&secret_seed);
        let public_key = *sk.public().as_bytes();
        Self {
            secret_seed,
            public_key,
        }
    }

    pub fn id(&self) -> String {
        device_id_of(&self.public_key)
    }

    pub fn fingerprint(&self) -> String {
        fingerprint_of(&self.public_key)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum MobileRelayMode {
    #[default]
    Auto,
    Direct,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MobileLinkConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub relay_mode: MobileRelayMode,
    #[serde(default = "default_direct_port")]
    pub direct_port: u16,
    #[serde(default = "default_relays_vec")]
    pub custom_relays: Vec<String>,
    #[serde(default)]
    pub public_address: String,
    #[serde(default)]
    pub device_name: String,
}

fn default_direct_port() -> u16 {
    DEFAULT_DIRECT_PORT
}

fn default_relays_vec() -> Vec<String> {
    DEFAULT_RELAYS.iter().map(|s| (*s).to_owned()).collect()
}

impl Default for MobileLinkConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            relay_mode: MobileRelayMode::Auto,
            direct_port: DEFAULT_DIRECT_PORT,
            custom_relays: default_relays_vec(),
            public_address: String::new(),
            device_name: String::new(),
        }
    }
}

pub fn normalize_relay_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = url::Url::parse(&with_scheme).ok()?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return None;
    }
    let host = parsed.host_str()?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
    {
        return None;
    }
    let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{}://{host}{port}", parsed.scheme()))
}

impl MobileLinkConfig {
    pub fn normalized(mut self) -> Self {
        if self.direct_port < 1024 {
            self.direct_port = DEFAULT_DIRECT_PORT;
        }
        let mut clean_relays = Vec::new();
        for r in self.custom_relays {
            if let Some(norm) = normalize_relay_url(&r)
                && !clean_relays.contains(&norm)
            {
                clean_relays.push(norm);
            }
        }
        if clean_relays.is_empty() {
            clean_relays = default_relays_vec();
        }
        self.custom_relays = clean_relays;
        self.public_address = self.public_address.trim().to_owned();
        self.device_name = self.device_name.trim().chars().take(64).collect();
        self
    }

    pub fn effective_relays(&self) -> Vec<String> {
        match self.relay_mode {
            MobileRelayMode::Direct => Vec::new(),
            MobileRelayMode::Auto => default_relays_vec(),
            MobileRelayMode::Custom => {
                if self.custom_relays.is_empty() {
                    default_relays_vec()
                } else {
                    self.custom_relays.clone()
                }
            }
        }
    }

    pub fn effective_device_name(&self) -> String {
        if !self.device_name.trim().is_empty() {
            return self.device_name.trim().to_owned();
        }
        default_host_device_name()
    }
}

pub fn default_host_device_name() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            #[cfg(unix)]
            {
                std::process::Command::new("hostname")
                    .output()
                    .ok()
                    .and_then(|o| String::from_utf8(o.stdout).ok())
            }
            #[cfg(not(unix))]
            {
                None
            }
        })
        .unwrap_or_else(|| "AntiCode".to_owned());
    let cleaned = raw.trim().trim_end_matches(".local").trim();
    if cleaned.is_empty() {
        "AntiCode".to_owned()
    } else {
        cleaned.chars().take(64).collect()
    }
}

pub fn desktop_kind() -> &'static str {
    if cfg!(target_os = "macos") {
        "mac"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn desktop_system_label() -> String {
    if cfg!(target_os = "macos") {
        "macOS".to_owned()
    } else if cfg!(target_os = "windows") {
        "Windows".to_owned()
    } else {
        "Linux".to_owned()
    }
}

pub fn is_lan_socket_addr(addr: &SocketAddr) -> bool {
    match addr.ip() {
        IpAddr::V4(v4) => v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00 || (v6.segments()[0] & 0xffc0) == 0xfe80,
    }
}

/// Filters & prioritizes advertised addresses for QR codes and `DeviceInfo` (LAN first, max 8).
pub fn select_advertised_addrs(discovered: &[SocketAddr], manual_public: Option<&str>) -> Vec<String> {
    const LIMIT: usize = 8;
    let manual = manual_public
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut lan = Vec::new();
    let mut public = Vec::new();
    if let Some(ref m) = manual {
        public.push(m.clone());
    }
    for addr in discovered {
        if addr.ip().is_loopback() || addr.ip().is_unspecified() {
            continue;
        }
        let s = addr.to_string();
        if manual.as_deref() == Some(s.as_str()) {
            continue;
        }
        if is_lan_socket_addr(addr) {
            if !lan.contains(&s) {
                lan.push(s);
            }
        } else if !public.contains(&s) {
            public.push(s);
        }
    }
    if lan.len() + public.len() <= LIMIT {
        lan.extend(public);
        return lan;
    }
    let reserved_public = public.len().min(LIMIT / 2);
    let lan_take = lan.len().min(LIMIT - reserved_public);
    let pub_take = (LIMIT - lan_take).min(public.len());
    let mut out = Vec::with_capacity(lan_take + pub_take);
    out.extend(lan.into_iter().take(lan_take));
    out.extend(public.into_iter().take(pub_take));
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PhonePushConfig {
    pub token: String,
    #[serde(default)]
    pub sandbox: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_input: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub notices: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairedPhone {
    pub id: String,
    pub key: String,
    pub name: String,
    pub system: String,
    pub fingerprint: String,
    pub paired_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push: Option<PhonePushConfig>,
}

impl PairedPhone {
    pub fn new(pub_key: &[u8; 32], name: String, system: String) -> Self {
        let now = now_epoch_ms();
        Self {
            id: device_id_of(pub_key),
            key: encode_b64url(pub_key),
            name: if name.trim().is_empty() {
                "BaoCode Phone".to_owned()
            } else {
                name.trim().to_owned()
            },
            system: system.trim().to_owned(),
            fingerprint: fingerprint_of(pub_key),
            paired_at_ms: now,
            last_seen_ms: Some(now),
            push: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ActivePairingOffer {
    pub name: String,
    pub public_key: [u8; 32],
    pub token: [u8; 16],
    pub expires_at_ms: u64,
    pub relays: Vec<String>,
    pub addrs: Vec<String>,
    pub direct: bool,
}

impl ActivePairingOffer {
    pub fn uri(&self) -> String {
        let mut obj = json!({
            "v": PAIRING_VERSION,
            "n": self.name,
            "k": encode_b64url(&self.public_key),
            "t": encode_b64url(&self.token),
            "x": self.expires_at_ms / 1000,
            "r": if self.direct { Vec::<String>::new() } else { self.relays.clone() },
            "a": self.addrs,
        });
        if self.direct {
            obj["d"] = json!(true);
        }
        let encoded = encode_b64url(obj.to_string().as_bytes());
        format!("{PAIRING_SCHEME}://pair?d={encoded}")
    }

    pub fn qr_svg(&self) -> Result<String> {
        let uri = self.uri();
        let code = QrCode::new(uri.as_bytes()).context("Generating pairing QR code")?;
        let svg = code
            .render::<svg::Color>()
            .min_dimensions(200, 200)
            .quiet_zone(true)
            .dark_color(svg::Color("#0f172a"))
            .light_color(svg::Color("#ffffff"))
            .build();
        Ok(svg)
    }

    pub fn is_expired(&self) -> bool {
        now_epoch_ms() >= self.expires_at_ms
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedMobileLinkState {
    pub version: u32,
    pub identity_secret_b64: String,
    pub config: MobileLinkConfig,
    #[serde(default)]
    pub phones: Vec<PairedPhone>,
}

pub fn state_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join("mobile_link.json")
}

pub async fn load_persisted_state(
    config_dir: &Path,
) -> Result<(DesktopIdentity, MobileLinkConfig, Vec<PairedPhone>)> {
    let path = state_file_path(config_dir);
    match fs::read(&path).await {
        Ok(bytes) => {
            if let Ok(parsed) = serde_json::from_slice::<PersistedMobileLinkState>(&bytes)
                && let Ok(seed_vec) = decode_b64url(&parsed.identity_secret_b64)
                && let Ok(seed) = <[u8; 32]>::try_from(seed_vec.as_slice())
            {
                let identity = DesktopIdentity::from_seed(seed);
                return Ok((identity, parsed.config.normalized(), parsed.phones));
            }
            // Corrupted file fallback: generate fresh identity without crashing startup.
            let identity = DesktopIdentity::generate()?;
            let config = MobileLinkConfig::default();
            save_persisted_state(config_dir, &identity, &config, &[]).await?;
            Ok((identity, config, Vec::new()))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let identity = DesktopIdentity::generate()?;
            let config = MobileLinkConfig::default();
            save_persisted_state(config_dir, &identity, &config, &[]).await?;
            Ok((identity, config, Vec::new()))
        }
        Err(err) => Err(err).context("Reading mobile_link.json"),
    }
}

pub async fn save_persisted_state(
    config_dir: &Path,
    identity: &DesktopIdentity,
    config: &MobileLinkConfig,
    phones: &[PairedPhone],
) -> Result<()> {
    fs::create_dir_all(config_dir).await?;
    let path = state_file_path(config_dir);
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let state = PersistedMobileLinkState {
        version: PAIRING_VERSION,
        identity_secret_b64: encode_b64url(&identity.secret_seed),
        config: config.clone().normalized(),
        phones: phones.to_vec(),
    };
    let bytes = serde_json::to_vec_pretty(&state)?;
    fs::write(&tmp, bytes).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).await;
    }
    #[cfg(not(unix))]
    if fs::try_exists(&path).await.unwrap_or(false) {
        let _ = fs::remove_file(&path).await;
    }
    if let Err(err) = fs::rename(&tmp, &path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safety_code_and_pairing_offer_match_baocode_v2_spec() {
        let desktop = DesktopIdentity::from_seed([1u8; 32]);
        let phone = DesktopIdentity::from_seed([2u8; 32]);

        let code = safety_code(&desktop.public_key, &phone.public_key);
        assert_eq!(code.len(), 4);
        for g in &code {
            assert_eq!(g.len(), 3);
            assert!(g.chars().all(|c| c.is_ascii_digit()));
        }
        // Asymmetric order (desktop first, phone second)
        assert_ne!(code, safety_code(&phone.public_key, &desktop.public_key));

        let offer = ActivePairingOffer {
            name: "AntiCode Mac".to_owned(),
            public_key: desktop.public_key,
            token: [9u8; 16],
            expires_at_ms: 1_800_000_000_000,
            relays: vec!["https://relay-hk1.baocode.dev".to_owned()],
            addrs: vec!["192.168.1.10:47500".to_owned()],
            direct: false,
        };
        let uri = offer.uri();
        assert!(uri.starts_with("baocode://pair?d="));
        let encoded = uri.strip_prefix("baocode://pair?d=").unwrap();
        let decoded: serde_json::Value =
            serde_json::from_slice(&decode_b64url(encoded).unwrap()).unwrap();
        assert_eq!(decoded["v"], 2);
        assert_eq!(decoded["n"], "AntiCode Mac");
        assert_eq!(decoded["x"], 1_800_000_000u64);
        assert_eq!(decoded["r"][0], "https://relay-hk1.baocode.dev");
        assert_eq!(decoded["a"][0], "192.168.1.10:47500");
        assert!(decoded.get("d").is_none());

        let svg = offer.qr_svg().unwrap();
        assert!(svg.contains("<svg") && svg.contains("</svg>"));
    }

    #[test]
    fn normalizes_relay_urls_and_prioritizes_lan_addrs() {
        assert_eq!(
            normalize_relay_url("relay-hk1.baocode.dev").as_deref(),
            Some("https://relay-hk1.baocode.dev")
        );
        assert_eq!(
            normalize_relay_url("https://relay.example.com:8443/").as_deref(),
            Some("https://relay.example.com:8443")
        );
        assert_eq!(normalize_relay_url("ftp://bad.example.com"), None);
        assert_eq!(normalize_relay_url("https://user:pass@bad.example.com"), None);

        let discovered: Vec<SocketAddr> = vec![
            "127.0.0.1:47500".parse().unwrap(),
            "203.0.113.5:47500".parse().unwrap(),
            "192.168.1.20:47500".parse().unwrap(),
        ];
        let addrs = select_advertised_addrs(&discovered, None);
        assert_eq!(addrs, vec!["192.168.1.20:47500", "203.0.113.5:47500"]);
    }

    #[test]
    fn sanitize_baocode_url_enforces_strict_allowlist() {
        assert_eq!(
            sanitize_baocode_url(Some(BAOCODE_WEBSITE_URL)),
            "https://baocode.dev/"
        );
        assert_eq!(
            sanitize_baocode_url(Some("  https://baocode.dev/download?os=ios#testflight  ")),
            "https://baocode.dev/download?os=ios#testflight"
        );
        assert_eq!(
            sanitize_baocode_url(Some("https://www.baocode.dev/docs")),
            "https://www.baocode.dev/docs"
        );
        assert_eq!(
            sanitize_baocode_url(Some(BAOCODE_GITHUB_URL)),
            "https://github.com/baocode-dev/baocode"
        );
        assert_eq!(
            sanitize_baocode_url(Some("https://github.com/baocode-dev/baocode/releases")),
            "https://github.com/baocode-dev/baocode/releases"
        );
        assert_eq!(
            sanitize_baocode_url(Some("https://WWW.GITHUB.COM/BaoCode-Dev/BaoCode/issues")),
            "https://www.github.com/BaoCode-Dev/BaoCode/issues"
        );

        for rejected in [
            None,
            Some(""),
            Some("   "),
            Some("not-a-url"),
            Some("http://baocode.dev"),
            Some("http://github.com/baocode-dev/baocode"),
            Some("javascript:alert(1)"),
            Some("file:///etc/passwd"),
            Some("data:text/html,<script>alert(1)</script>"),
            Some("https://user:pass@baocode.dev"),
            Some("https://user@github.com/baocode-dev/baocode"),
            Some("https://baocode.dev@evil.example"),
            Some("https://baocode.dev:8443/"),
            Some("https://github.com:8443/baocode-dev/baocode"),
            Some("https://evil.example"),
            Some("https://evil.baocode.dev"),
            Some("https://baocode.dev.evil.example"),
            Some("https://notgithub.com/baocode-dev/baocode"),
            Some("https://github.com/baocode-dev/baocode-evil"),
            Some("https://github.com/baocode-dev/baocode2"),
            Some("https://github.com/baocode-dev"),
            Some("https://github.com/other/repo"),
            Some("https://github.com/baocode-dev/baocode/../other"),
        ] {
            assert_eq!(
                sanitize_baocode_url(rejected),
                BAOCODE_WEBSITE_URL,
                "expected fallback for {rejected:?}"
            );
        }
    }
}
