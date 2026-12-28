use anyhow::{Context, Result, bail};
use russh::{ChannelMsg, MethodKind, MethodSet, client, keys};
use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{fs, io::AsyncWriteExt, process::Command, sync::Mutex, time::timeout};
use uuid::Uuid;

pub const LOCAL_ALIAS: &str = "local";
pub const WSL_PREFIX: &str = "wsl:";
pub const HOST_KEY_UNKNOWN_PREFIX: &str = "HOST_KEY_UNKNOWN:";
pub const HOST_KEY_CHANGED_PREFIX: &str = "HOST_KEY_CHANGED:";
pub const SSH_AUTH_PROMPT_EVENT: &str = "ssh:auth-prompt";
pub const SSH_AUTH_PROMPT_CLOSED_EVENT: &str = "ssh:auth-prompt-closed";
pub const SSH_AUTH_CANCELLED_MESSAGE: &str = "已取消 SSH 交互式认证。";
pub const SSH_CONNECT_TIMEOUT: Duration = Duration::from_secs(25);
const SSH_INTERACTIVE_ROUND_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_KBD_INTERACTIVE_ROUNDS: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TargetKind {
    Local,
    Wsl,
    Ssh,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethod {
    AppKey,
    Password,
    PrivateKey,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub alias: String,
    pub label: String,
    pub kind: TargetKind,
    pub hostname: String,
    pub user: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wsl_distro: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_method: Option<AuthMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
}

pub const OFFICIAL_DATA_DIR: &str = "antigravity";
pub const OFFICIAL_INSIDERS_DATA_DIR: &str = "antigravity-insiders";
pub const ISOLATED_DATA_DIR: &str = "antigravity-desktop";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum DataDirMode {
    #[default]
    Shared,
    SharedInsiders,
    Isolated,
}

impl DataDirMode {
    pub fn is_shared(self) -> bool {
        matches!(self, Self::Shared | Self::SharedInsiders)
    }

    pub fn app_data_dir_name(self) -> &'static str {
        match self {
            Self::Shared => OFFICIAL_DATA_DIR,
            Self::SharedInsiders => OFFICIAL_INSIDERS_DATA_DIR,
            Self::Isolated => ISOLATED_DATA_DIR,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum LsProxyMode {
    #[default]
    System,
    Direct,
    Custom,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct LsProxyConfig {
    pub mode: LsProxyMode,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub no_proxy: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LsProxyRuntimeState {
    pub mode: LsProxyMode,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub display_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub no_proxy: String,
    pub fingerprint: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct LsProxyEnvPlan {
    pub set: Vec<(String, String)>,
    pub unset: Vec<String>,
}

const LOOPBACK_NO_PROXY_ENTRIES: [&str; 4] = ["127.0.0.1", "localhost", "::1", ".localhost"];

const MANAGED_PROXY_ENV_KEYS: [&str; 9] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "AGY_LLM_GATEWAY_PROXY_URL",
];

pub fn validate_ls_proxy_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("独立代理地址不能为空。");
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("代理地址不能包含空格或控制字符。");
    }
    if trimmed.chars().count() > 512 {
        bail!("代理地址过长（最多 512 个字符）。");
    }
    let parsed = url::Url::parse(trimmed).context("代理地址不是合法 URL。")?;
    if !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h") {
        bail!("代理协议仅支持 http://、https://、socks5:// 或 socks5h://。");
    }
    if parsed.host_str().is_none_or(|h| h.trim().is_empty()) {
        bail!("代理地址缺少主机名。");
    }
    Ok(trimmed.to_owned())
}

pub fn normalize_no_proxy_list(raw: &str) -> String {
    let cleaned = sanitize_single_line_setting(raw, 1024);
    if cleaned.is_empty() {
        return String::new();
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for token in cleaned.split(|c: char| c == ',' || c.is_whitespace()) {
        let item = token.trim();
        if item.is_empty() {
            continue;
        }
        let key = item.to_ascii_lowercase();
        if seen.insert(key) {
            out.push(item.to_owned());
        }
    }
    out.join(",")
}

pub fn merge_no_proxy_with_loopback(raw: &str) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for item in LOOPBACK_NO_PROXY_ENTRIES {
        seen.insert(item.to_ascii_lowercase());
        out.push(item.to_owned());
    }
    let user = normalize_no_proxy_list(raw);
    if !user.is_empty() {
        for item in user.split(',') {
            let trimmed = item.trim();
            if trimmed.is_empty() {
                continue;
            }
            let key = trimmed.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(trimmed.to_owned());
            }
        }
    }
    out.join(",")
}

pub fn redact_proxy_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(mut parsed) = url::Url::parse(trimmed) {
        if parsed.password().is_some() {
            let _ = parsed.set_password(Some("***"));
            let mut rendered: String = parsed.into();
            // Keep canonical non-trailing-slash style if input had no path
            if !trimmed.ends_with('/')
                && let Some(stripped) = rendered.strip_suffix('/')
                && url::Url::parse(stripped).is_ok()
            {
                rendered = stripped.to_owned();
            }
            return rendered;
        }
        return trimmed.to_owned();
    }
    if let Some((scheme, rest)) = trimmed.split_once("://")
        && let Some((userinfo, host_part)) = rest.rsplit_once('@')
    {
        if let Some((user, _)) = userinfo.split_once(':') {
            return format!("{scheme}://{user}:***@{host_part}");
        }
        return format!("{scheme}://***@{host_part}");
    }
    trimmed.to_owned()
}

fn fnv1a64_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

impl LsProxyConfig {
    pub fn sanitize(&mut self) {
        self.url = sanitize_single_line_setting(&self.url, 512);
        self.no_proxy = normalize_no_proxy_list(&self.no_proxy);
    }

    pub fn is_empty_default(&self) -> bool {
        self.mode == LsProxyMode::System && self.url.is_empty() && self.no_proxy.is_empty()
    }

    /// Returns the effective proxy mode & values actually applied when spawning LS or downloading.
    /// If `Custom` has an invalid/empty URL (e.g. from hand-edited JSON), falls back safely to `System`.
    pub fn effective(&self) -> Self {
        match self.mode {
            LsProxyMode::System => Self {
                mode: LsProxyMode::System,
                url: String::new(),
                no_proxy: String::new(),
            },
            LsProxyMode::Direct => Self {
                mode: LsProxyMode::Direct,
                url: String::new(),
                no_proxy: String::new(),
            },
            LsProxyMode::Custom => match validate_ls_proxy_url(&self.url) {
                Ok(valid_url) => Self {
                    mode: LsProxyMode::Custom,
                    url: valid_url,
                    no_proxy: normalize_no_proxy_list(&self.no_proxy),
                },
                Err(_) => Self {
                    mode: LsProxyMode::System,
                    url: String::new(),
                    no_proxy: String::new(),
                },
            },
        }
    }

    pub fn fingerprint(&self) -> String {
        let eff = self.effective();
        let canonical = match eff.mode {
            LsProxyMode::System => "system".to_owned(),
            LsProxyMode::Direct => "direct".to_owned(),
            LsProxyMode::Custom => format!("custom\n{}\n{}", eff.url, eff.no_proxy),
        };
        fnv1a64_hex(&canonical)
    }

    pub fn runtime_state(&self) -> LsProxyRuntimeState {
        let eff = self.effective();
        LsProxyRuntimeState {
            mode: eff.mode,
            display_url: match eff.mode {
                LsProxyMode::Custom => redact_proxy_url(&eff.url),
                _ => String::new(),
            },
            no_proxy: match eff.mode {
                LsProxyMode::Custom => eff.no_proxy.clone(),
                _ => String::new(),
            },
            fingerprint: self.fingerprint(),
        }
    }

    pub fn env_plan(&self) -> LsProxyEnvPlan {
        let eff = self.effective();
        match eff.mode {
            LsProxyMode::System => LsProxyEnvPlan::default(),
            LsProxyMode::Direct => LsProxyEnvPlan {
                unset: MANAGED_PROXY_ENV_KEYS
                    .iter()
                    .filter(|&&k| !k.eq_ignore_ascii_case("NO_PROXY"))
                    .map(|&k| k.to_owned())
                    .collect(),
                set: vec![
                    ("NO_PROXY".to_owned(), "*".to_owned()),
                    ("no_proxy".to_owned(), "*".to_owned()),
                ],
            },
            LsProxyMode::Custom => {
                let merged_no_proxy = merge_no_proxy_with_loopback(&eff.no_proxy);
                LsProxyEnvPlan {
                    unset: vec!["AGY_LLM_GATEWAY_PROXY_URL".to_owned()],
                    set: vec![
                        ("HTTP_PROXY".to_owned(), eff.url.clone()),
                        ("HTTPS_PROXY".to_owned(), eff.url.clone()),
                        ("ALL_PROXY".to_owned(), eff.url.clone()),
                        ("http_proxy".to_owned(), eff.url.clone()),
                        ("https_proxy".to_owned(), eff.url.clone()),
                        ("all_proxy".to_owned(), eff.url),
                        ("NO_PROXY".to_owned(), merged_no_proxy.clone()),
                        ("no_proxy".to_owned(), merged_no_proxy),
                    ],
                }
            }
        }
    }

    /// Encodes the proxy override as a 3-line POSIX `sh` stdin control payload
    /// (`mode\nurl\nno_proxy\n`) so WSL2/SSH can apply proxy env without exposing
    /// credentials in remote `ps` argv or relying on `WSLENV`/`SendEnv`.
    /// Returns `None` for `System` mode (no stdin header read/written).
    pub fn stdin_control_payload(&self) -> Option<Vec<u8>> {
        let eff = self.effective();
        match eff.mode {
            LsProxyMode::System => None,
            LsProxyMode::Direct => Some(b"direct\n\n*\n".to_vec()),
            LsProxyMode::Custom => {
                let merged_no_proxy = merge_no_proxy_with_loopback(&eff.no_proxy);
                Some(format!("custom\n{}\n{}\n", eff.url, merged_no_proxy).into_bytes())
            }
        }
    }

    pub fn log_summary(&self) -> String {
        let eff = self.effective();
        match eff.mode {
            LsProxyMode::System => "system".to_owned(),
            LsProxyMode::Direct => "direct".to_owned(),
            LsProxyMode::Custom => format!("custom({})", redact_proxy_url(&eff.url)),
        }
    }
}

fn is_zero_u8(v: &u8) -> bool {
    *v == 0
}

fn default_reply_suggestion_source() -> String {
    "auto".to_owned()
}

fn sanitize_reply_suggestion_source(raw: &str) -> String {
    let lowered = raw.trim().to_ascii_lowercase();
    if matches!(lowered.as_str(), "auto" | "builtin" | "native") {
        lowered
    } else {
        default_reply_suggestion_source()
    }
}

fn default_update_channel() -> String {
    "stable".to_owned()
}

fn default_browser_engine_mode() -> String {
    "native".to_owned()
}

pub fn sanitize_browser_engine_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "chrome" => "chrome".to_owned(),
        _ => default_browser_engine_mode(),
    }
}

fn default_browser_mirror_mode() -> String {
    "auto".to_owned()
}

fn sanitize_browser_mirror_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "npmmirror" => "npmmirror".to_owned(),
        "official" => "official".to_owned(),
        "custom" => "custom".to_owned(),
        _ => default_browser_mirror_mode(),
    }
}

fn sanitize_single_line_setting(raw: &str, max_len: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return String::new();
    }
    trimmed.chars().take(max_len).collect()
}

fn default_true() -> bool {
    true
}

fn default_notification_when() -> String {
    "unfocused".to_owned()
}

fn default_notification_sound() -> String {
    "chime".to_owned()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NotificationEvents {
    #[serde(default = "default_true")]
    pub approval: bool,
    #[serde(default = "default_true")]
    pub finished: bool,
}

impl Default for NotificationEvents {
    fn default() -> Self {
        Self {
            approval: true,
            finished: true,
        }
    }
}

fn sanitize_notification_when(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("always") {
        "always".to_owned()
    } else {
        default_notification_when()
    }
}

fn sanitize_notification_sound(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("chime") {
        return "chime".to_owned();
    }
    if trimmed.eq_ignore_ascii_case("ping") {
        return "ping".to_owned();
    }
    if trimmed.eq_ignore_ascii_case("none") {
        return "none".to_owned();
    }
    let prefix = "system:";
    if trimmed.len() > prefix.len() && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix) {
        let name = trimmed[prefix.len()..].trim();
        if !name.is_empty()
            && name.len() <= 128
            && !name.starts_with('.')
            && !name.contains("..")
            && !name.contains('/')
            && !name.contains('\\')
            && !name.chars().any(char::is_control)
        {
            return format!("system:{name}");
        }
    }
    default_notification_sound()
}

fn sanitize_update_channel(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("dev") {
        "dev".to_owned()
    } else {
        default_update_channel()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    pub auto_connect: bool,
    pub default_target: String,
    pub data_dir_mode: DataDirMode,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub host_data_dir_modes: BTreeMap<String, DataDirMode>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub host_ls_proxies: BTreeMap<String, LsProxyConfig>,
    pub hidden_projects: BTreeMap<String, Vec<String>>,
    pub pinned_projects: BTreeMap<String, Vec<String>>,
    pub project_aliases: BTreeMap<String, BTreeMap<String, String>>,
    pub collapsed_projects: BTreeMap<String, Vec<String>>,
    pub external_editor: String,
    #[serde(default = "default_true")]
    pub notifications_enabled: bool,
    #[serde(default)]
    pub notification_events: NotificationEvents,
    #[serde(default = "default_notification_when")]
    pub notification_when: String,
    #[serde(default = "default_notification_sound")]
    pub notification_sound: String,
    #[serde(default = "default_true")]
    pub notification_dock_badge: bool,
    pub minimize_to_tray: bool,
    pub cache_keepalive_enabled: bool,
    pub auto_compact_tokens: u64,
    pub low_quota_alert_percent: u8,
    pub stall_hint_minutes: u32,
    pub theme_preset: String,
    pub send_shortcut: String,
    pub default_model: String,
    pub default_effort: String,
    #[serde(default)]
    pub response_language: String,
    pub show_reply_suggestions: bool,
    #[serde(default = "default_reply_suggestion_source")]
    pub reply_suggestion_source: String,
    pub approval_policy: String,
    pub paste_collapse_threshold: u32,
    pub persist_composer_drafts: bool,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub custom_keybindings: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "is_zero_u8")]
    pub keybindings_version: u8,
    pub code_font_family: String,
    pub code_font_size: f64,
    pub code_line_height: f64,
    pub code_font_ligatures: bool,
    pub terminal_font_family: String,
    pub terminal_font_size: f64,
    pub terminal_line_height: f64,
    pub terminal_cursor_style: String,
    pub terminal_cursor_blink: bool,
    pub terminal_scrollback: u32,
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    #[serde(default = "default_browser_engine_mode")]
    pub browser_engine_mode: String,
    #[serde(default)]
    pub browser_custom_executable_path: String,
    #[serde(default = "default_browser_mirror_mode")]
    pub browser_mirror_mode: String,
    #[serde(default)]
    pub browser_custom_mirror_base: String,
    #[serde(default)]
    pub browser_download_proxy: String,
}

const VALID_EXTERNAL_EDITORS: [&str; 5] = ["auto", "cursor", "vscode", "zed", "windsurf"];

fn strip_windows_extended_prefix(path: &str) -> Cow<'_, str> {
    if let Some(rest) = path
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| path.strip_prefix(r"\\?\unc\"))
        .or_else(|| path.strip_prefix("//?/UNC/"))
        .or_else(|| path.strip_prefix("//?/unc/"))
    {
        return Cow::Owned(format!(r"\\{rest}"));
    }
    if let Some(rest) = path
        .strip_prefix(r"\\?\")
        .or_else(|| path.strip_prefix("//?/"))
    {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return Cow::Borrowed(rest);
        }
    }
    Cow::Borrowed(path)
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn is_unc_path(path: &str) -> bool {
    if let Some(rest) = path.strip_prefix(r"\\") {
        return rest.chars().next().is_some_and(|c| c != '\\' && c != '/');
    }
    if let Some(rest) = path.strip_prefix("//") {
        return rest.chars().next().is_some_and(|c| c != '/' && c != '\\');
    }
    false
}

fn collapse_slashes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_slash = false;
    for ch in input.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
                prev_slash = true;
            }
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    out
}

/// Normalizes a project path into a canonical comparison key.
/// - Strips redundant trailing slashes while keeping root paths (`/` or `C:/`).
/// - Normalizes separators and folds case on Windows drive and UNC paths (including `\\wsl.localhost\...`).
/// - Preserves case sensitivity on POSIX paths.
pub fn normalize_project_path_key(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let stripped = strip_windows_extended_prefix(trimmed);
    let raw = stripped.as_ref();

    if is_windows_drive_path(raw) {
        let mut normalized = collapse_slashes(&raw.replace('\\', "/"));
        if normalized.len() == 2 {
            normalized.push('/');
        } else {
            while normalized.len() > 3 && normalized.ends_with('/') {
                normalized.pop();
            }
        }
        return normalized.to_lowercase();
    }

    if is_unc_path(raw) {
        let rest = raw.trim_start_matches(['\\', '/']);
        let collapsed = collapse_slashes(&rest.replace('\\', "/"));
        let trimmed_rest = collapsed.trim_end_matches('/');
        if trimmed_rest.is_empty() {
            return "//".to_owned();
        }
        return format!("//{}", trimmed_rest.to_lowercase());
    }

    if !raw.starts_with('/') && raw.contains('\\') {
        let mut normalized = collapse_slashes(&raw.replace('\\', "/"));
        while normalized.len() > 1 && normalized.ends_with('/') {
            normalized.pop();
        }
        return normalized.to_lowercase();
    }

    let mut normalized = collapse_slashes(raw);
    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    normalized
}

pub fn clean_project_path_for_storage(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let stripped = strip_windows_extended_prefix(trimmed);
    let raw = stripped.as_ref();

    if is_windows_drive_path(raw) {
        let mut cleaned = raw.to_owned();
        while cleaned.len() > 3 && (cleaned.ends_with('\\') || cleaned.ends_with('/')) {
            cleaned.pop();
        }
        return cleaned;
    }

    if is_unc_path(raw) {
        let mut cleaned = raw.to_owned();
        while cleaned.len() > 2 && (cleaned.ends_with('\\') || cleaned.ends_with('/')) {
            cleaned.pop();
        }
        return cleaned;
    }

    let mut cleaned = raw.to_owned();
    while cleaned.len() > 1 && cleaned.ends_with('/') {
        cleaned.pop();
    }
    cleaned
}

fn sanitize_project_list_map(map: BTreeMap<String, Vec<String>>) -> BTreeMap<String, Vec<String>> {
    let mut out = BTreeMap::new();
    for (host, paths) in map {
        let host = host.trim();
        if host.is_empty() {
            continue;
        }
        let mut seen = Vec::new();
        let mut cleaned_paths = Vec::new();
        for path in paths {
            let key = normalize_project_path_key(&path);
            if key.is_empty() || seen.iter().any(|existing| existing == &key) {
                continue;
            }
            seen.push(key);
            cleaned_paths.push(clean_project_path_for_storage(&path));
        }
        if !cleaned_paths.is_empty() {
            out.insert(host.to_owned(), cleaned_paths);
        }
    }
    out
}

fn sanitize_project_aliases_map(
    map: BTreeMap<String, BTreeMap<String, String>>,
) -> BTreeMap<String, BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    for (host, aliases) in map {
        let host = host.trim();
        if host.is_empty() {
            continue;
        }
        let mut cleaned_inner = BTreeMap::new();
        for (path, alias) in aliases {
            let cleaned_path = clean_project_path_for_storage(&path);
            let alias = alias.trim();
            if cleaned_path.is_empty() || alias.is_empty() {
                continue;
            }
            cleaned_inner.insert(cleaned_path, alias.to_owned());
        }
        if !cleaned_inner.is_empty() {
            out.insert(host.to_owned(), cleaned_inner);
        }
    }
    out
}

fn sanitize_external_editor(editor: &str) -> String {
    let lowered = editor.trim().to_ascii_lowercase();
    if VALID_EXTERNAL_EDITORS.contains(&lowered.as_str()) {
        lowered
    } else {
        "auto".to_owned()
    }
}

fn sanitize_font_family(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(256));
    let mut prev_space = true;
    let mut count = 0usize;
    for ch in raw.chars() {
        let unsafe_char = matches!(ch, ';' | '{' | '}' | '<' | '>' | '\\') || ch.is_control();
        let mapped = if unsafe_char || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if mapped == ' ' {
            if prev_space {
                continue;
            }
            prev_space = true;
        } else {
            prev_space = false;
        }
        if count >= 256 {
            break;
        }
        cleaned.push(mapped);
        count += 1;
    }
    cleaned.trim().to_owned()
}

fn sanitize_clamped_f64(value: f64, default: f64, min: f64, max: f64, decimals: i32) -> f64 {
    if !value.is_finite() {
        return default;
    }
    let clamped = value.clamp(min, max);
    let factor = 10_f64.powi(decimals);
    (clamped * factor).round() / factor
}

fn sanitize_terminal_cursor_style(raw: &str) -> String {
    let lowered = raw.trim().to_ascii_lowercase();
    if matches!(lowered.as_str(), "block" | "underline" | "bar") {
        lowered
    } else {
        "block".to_owned()
    }
}

pub fn sanitize_response_language(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(128));
    let mut prev_space = true;
    let mut count = 0usize;
    for ch in raw.chars() {
        if matches!(ch, '<' | '>')
            || matches!(ch, '\u{200b}' | '\u{feff}' | '\u{2060}')
            || (!ch.is_whitespace() && ch.is_control())
        {
            continue;
        }
        if ch.is_whitespace() {
            if prev_space {
                continue;
            }
            if count >= 100 {
                break;
            }
            cleaned.push(' ');
            prev_space = true;
            count += 1;
        } else {
            if count >= 100 {
                break;
            }
            cleaned.push(ch);
            prev_space = false;
            count += 1;
        }
    }
    let trimmed = cleaned.trim_end();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .all(|c| matches!(c, ' ' | '\u{200c}' | '\u{200d}'))
        || trimmed.eq_ignore_ascii_case("auto")
        || trimmed.eq_ignore_ascii_case("default")
    {
        return String::new();
    }
    trimmed.to_owned()
}

impl AppSettings {
    pub fn effective_data_dir_mode(&self, host: &str) -> DataDirMode {
        self.host_data_dir_modes
            .get(host)
            .copied()
            .unwrap_or(self.data_dir_mode)
    }

    pub fn effective_app_data_dir(&self, host: &str) -> &'static str {
        self.effective_data_dir_mode(host).app_data_dir_name()
    }

    pub fn effective_ls_proxy(&self, host: &str) -> LsProxyConfig {
        self.host_ls_proxies
            .get(host)
            .cloned()
            .unwrap_or_default()
            .effective()
    }

    pub fn validate_for_save(&self) -> Result<()> {
        for (host, cfg) in &self.host_ls_proxies {
            if cfg.mode == LsProxyMode::Custom {
                validate_ls_proxy_url(&cfg.url)
                    .with_context(|| format!("宿主 '{host}' 的独立代理地址无效"))?;
            }
        }
        Ok(())
    }

    pub fn is_project_hidden(&self, host: &str, path: &str) -> bool {
        let host = host.trim();
        let target_key = normalize_project_path_key(path);
        if host.is_empty() || target_key.is_empty() {
            return false;
        }
        self.hidden_projects.get(host).is_some_and(|list| {
            list.iter()
                .any(|entry| normalize_project_path_key(entry) == target_key)
        })
    }

    pub fn hide_project(&mut self, host: &str, path: &str) {
        let host = host.trim();
        let target_key = normalize_project_path_key(path);
        if host.is_empty() || target_key.is_empty() {
            return;
        }
        let cleaned = clean_project_path_for_storage(path);
        let entries = self.hidden_projects.entry(host.to_owned()).or_default();
        if !entries
            .iter()
            .any(|entry| normalize_project_path_key(entry) == target_key)
        {
            entries.push(cleaned);
        }
    }

    pub fn unhide_project(&mut self, host: &str, path: &str) {
        let host = host.trim();
        let target_key = normalize_project_path_key(path);
        if host.is_empty() || target_key.is_empty() {
            return;
        }
        let should_remove_host = if let Some(entries) = self.hidden_projects.get_mut(host) {
            entries.retain(|entry| normalize_project_path_key(entry) != target_key);
            entries.is_empty()
        } else {
            false
        };
        if should_remove_host {
            self.hidden_projects.remove(host);
        }
    }

    fn sanitize(&mut self) {
        let trimmed_target = self.default_target.trim();
        self.default_target = if trimmed_target.is_empty() {
            LOCAL_ALIAS.to_owned()
        } else {
            trimmed_target.to_owned()
        };
        self.host_data_dir_modes = std::mem::take(&mut self.host_data_dir_modes)
            .into_iter()
            .filter_map(|(k, v)| {
                let k = k.trim();
                (!k.is_empty()).then(|| (k.to_owned(), v))
            })
            .collect();
        self.host_ls_proxies = std::mem::take(&mut self.host_ls_proxies)
            .into_iter()
            .filter_map(|(k, mut v)| {
                let k = k.trim();
                if k.is_empty() {
                    return None;
                }
                v.sanitize();
                (!v.is_empty_default()).then(|| (k.to_owned(), v))
            })
            .collect();
        self.hidden_projects = sanitize_project_list_map(std::mem::take(&mut self.hidden_projects));
        self.pinned_projects = sanitize_project_list_map(std::mem::take(&mut self.pinned_projects));
        self.collapsed_projects =
            sanitize_project_list_map(std::mem::take(&mut self.collapsed_projects));
        self.project_aliases =
            sanitize_project_aliases_map(std::mem::take(&mut self.project_aliases));
        self.external_editor = sanitize_external_editor(&self.external_editor);
        self.notification_when = sanitize_notification_when(&self.notification_when);
        self.notification_sound = sanitize_notification_sound(&self.notification_sound);
        self.low_quota_alert_percent = self.low_quota_alert_percent.min(100);
        let trimmed_theme = self.theme_preset.trim();
        self.theme_preset = if trimmed_theme.is_empty() {
            "default".to_owned()
        } else {
            trimmed_theme.to_owned()
        };
        let send_mode = self.send_shortcut.trim().to_ascii_lowercase();
        self.send_shortcut = if send_mode == "ctrl_enter" {
            "ctrl_enter".to_owned()
        } else {
            "enter".to_owned()
        };
        self.default_model = self.default_model.trim().to_owned();
        let effort = self.default_effort.trim().to_ascii_lowercase();
        self.default_effort = if matches!(effort.as_str(), "low" | "medium" | "high" | "xhigh") {
            effort
        } else {
            String::new()
        };
        self.response_language = sanitize_response_language(&self.response_language);
        self.reply_suggestion_source =
            sanitize_reply_suggestion_source(&self.reply_suggestion_source);
        let policy = self.approval_policy.trim().to_ascii_lowercase();
        self.approval_policy = if matches!(policy.as_str(), "ask" | "auto_safe" | "auto_all") {
            policy
        } else {
            "ask".to_owned()
        };
        self.paste_collapse_threshold = self.paste_collapse_threshold.min(20_000);
        self.custom_keybindings = std::mem::take(&mut self.custom_keybindings)
            .into_iter()
            .filter_map(|(k, v)| {
                let k = k.trim();
                let v = v.trim();
                (!k.is_empty() && !v.is_empty() && k.len() <= 64 && v.len() <= 64)
                    .then(|| (k.to_owned(), v.to_owned()))
            })
            .collect();
        self.code_font_family = sanitize_font_family(&self.code_font_family);
        self.code_font_size = sanitize_clamped_f64(self.code_font_size, 13.0, 10.0, 24.0, 1);
        self.code_line_height = sanitize_clamped_f64(self.code_line_height, 1.5, 1.1, 2.2, 2);
        self.terminal_font_family = sanitize_font_family(&self.terminal_font_family);
        self.terminal_font_size =
            sanitize_clamped_f64(self.terminal_font_size, 12.5, 10.0, 24.0, 1);
        self.terminal_line_height =
            sanitize_clamped_f64(self.terminal_line_height, 1.38, 1.0, 2.2, 2);
        self.terminal_cursor_style = sanitize_terminal_cursor_style(&self.terminal_cursor_style);
        self.terminal_scrollback = self.terminal_scrollback.clamp(500, 50_000);
        self.update_channel = sanitize_update_channel(&self.update_channel);
        self.browser_engine_mode = sanitize_browser_engine_mode(&self.browser_engine_mode);
        self.browser_custom_executable_path =
            sanitize_single_line_setting(&self.browser_custom_executable_path, 1024);
        self.browser_mirror_mode = sanitize_browser_mirror_mode(&self.browser_mirror_mode);
        self.browser_custom_mirror_base =
            sanitize_single_line_setting(&self.browser_custom_mirror_base, 512);
        self.browser_download_proxy =
            sanitize_single_line_setting(&self.browser_download_proxy, 512);
    }
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            auto_connect: true,
            default_target: LOCAL_ALIAS.to_owned(),
            data_dir_mode: DataDirMode::Shared,
            host_data_dir_modes: BTreeMap::new(),
            host_ls_proxies: BTreeMap::new(),
            hidden_projects: BTreeMap::new(),
            pinned_projects: BTreeMap::new(),
            project_aliases: BTreeMap::new(),
            collapsed_projects: BTreeMap::new(),
            external_editor: "auto".to_owned(),
            notifications_enabled: true,
            notification_events: NotificationEvents::default(),
            notification_when: default_notification_when(),
            notification_sound: default_notification_sound(),
            notification_dock_badge: true,
            minimize_to_tray: false,
            cache_keepalive_enabled: false,
            auto_compact_tokens: 0,
            low_quota_alert_percent: 15,
            stall_hint_minutes: 5,
            theme_preset: "default".to_owned(),
            send_shortcut: "enter".to_owned(),
            default_model: String::new(),
            default_effort: String::new(),
            response_language: String::new(),
            show_reply_suggestions: true,
            reply_suggestion_source: default_reply_suggestion_source(),
            approval_policy: "ask".to_owned(),
            paste_collapse_threshold: 600,
            persist_composer_drafts: false,
            custom_keybindings: BTreeMap::new(),
            keybindings_version: 0,
            code_font_family: String::new(),
            code_font_size: 13.0,
            code_line_height: 1.5,
            code_font_ligatures: false,
            terminal_font_family: String::new(),
            terminal_font_size: 12.5,
            terminal_line_height: 1.38,
            terminal_cursor_style: "block".to_owned(),
            terminal_cursor_blink: true,
            terminal_scrollback: 5000,
            update_channel: default_update_channel(),
            browser_engine_mode: default_browser_engine_mode(),
            browser_custom_executable_path: String::new(),
            browser_mirror_mode: default_browser_mirror_mode(),
            browser_custom_mirror_base: String::new(),
            browser_download_proxy: String::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostInput {
    pub previous_alias: Option<String>,
    pub alias: String,
    pub hostname: String,
    pub port: u16,
    pub user: String,
    pub auth_method: AuthMethod,
    pub password: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostRecord {
    pub endpoint: String,
    pub hostname: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub public_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyPrompt {
    pub hostname: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub public_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_fingerprint: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSshHost {
    alias: String,
    hostname: String,
    port: u16,
    user: String,
    auth_method: AuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    private_key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    passphrase: Option<String>,
}

impl StoredSshHost {
    fn to_host(&self) -> Host {
        Host {
            alias: self.alias.clone(),
            label: self.alias.clone(),
            kind: TargetKind::Ssh,
            hostname: self.hostname.clone(),
            user: self.user.clone(),
            port: self.port,
            wsl_distro: None,
            auth_method: Some(self.auth_method.clone()),
            private_key_path: self.private_key_path.clone(),
            has_password: self.password.as_deref().is_some_and(|s| !s.is_empty()),
            has_passphrase: self.passphrase.as_deref().is_some_and(|s| !s.is_empty()),
        }
    }
}

#[derive(Clone, Debug)]
pub enum ResolvedAuth {
    AppKey {
        private_key_path: PathBuf,
    },
    Password {
        password: Option<String>,
    },
    PrivateKey {
        path: PathBuf,
        passphrase: Option<String>,
    },
}

#[derive(Clone, Debug)]
pub struct SshSettings {
    pub host: Host,
    pub auth: ResolvedAuth,
    pub expected_host_key: Option<KnownHostRecord>,
}

#[derive(Clone, Debug)]
pub enum TargetTransport {
    Local,
    Wsl { distro: String },
    Ssh(Box<SshSettings>),
}

#[derive(Clone, Debug)]
pub struct ResolvedTarget {
    pub host: Host,
    pub transport: TargetTransport,
}

#[derive(Clone)]
pub struct SshStore {
    config_dir: PathBuf,
    io_lock: Arc<Mutex<()>>,
}

pub(crate) fn hidden_command(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

pub fn extract_host_key_error(err: &anyhow::Error) -> Option<String> {
    let text = format!("{err:#}");
    for prefix in [HOST_KEY_UNKNOWN_PREFIX, HOST_KEY_CHANGED_PREFIX] {
        if let Some(idx) = text.find(prefix) {
            return Some(text[idx..].to_owned());
        }
    }
    None
}

pub fn wrap_preserving_host_key(
    err: anyhow::Error,
    context: impl std::fmt::Display,
) -> anyhow::Error {
    if let Some(raw) = extract_host_key_error(&err) {
        return anyhow::anyhow!(raw);
    }
    err.context(context.to_string())
}

pub fn endpoint_key(hostname: &str, port: u16) -> String {
    format!("{}:{}", hostname.trim().to_ascii_lowercase(), port)
}

pub fn local_host() -> Host {
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_default();
    Host {
        alias: LOCAL_ALIAS.to_owned(),
        label: "本机".to_owned(),
        kind: TargetKind::Local,
        hostname: "localhost".to_owned(),
        user,
        port: 0,
        wsl_distro: None,
        auth_method: None,
        private_key_path: None,
        has_password: false,
        has_passphrase: false,
    }
}

pub fn wsl_host(distro: String) -> Host {
    Host {
        alias: format!("{WSL_PREFIX}{distro}"),
        label: format!("WSL · {distro}"),
        kind: TargetKind::Wsl,
        hostname: "localhost".to_owned(),
        user: String::new(),
        port: 0,
        wsl_distro: Some(distro),
        auth_method: None,
        private_key_path: None,
        has_password: false,
        has_passphrase: false,
    }
}

pub fn parse_wsl_list_output(bytes: &[u8]) -> Vec<String> {
    if bytes.is_empty() {
        return Vec::new();
    }
    let decoded = if bytes.starts_with(&[0xFF, 0xFE]) {
        decode_utf16_le(&bytes[2..])
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        decode_utf16_be(&bytes[2..])
    } else if bytes.len() >= 2
        && bytes.len().is_multiple_of(2)
        && bytes.iter().skip(1).step_by(2).any(|&b| b == 0)
    {
        decode_utf16_le(bytes)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };

    let mut distros = Vec::new();
    for line in decoded.trim_start_matches('\u{feff}').lines() {
        let cleaned = line.replace(['\0', '\r'], "").trim().to_owned();
        if !cleaned.is_empty() && !distros.iter().any(|existing| existing == &cleaned) {
            distros.push(cleaned);
        }
    }
    distros
}

fn decode_utf16_le(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    String::from_utf16_lossy(&units)
}

fn decode_utf16_be(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
        .collect();
    String::from_utf16_lossy(&units)
}

pub async fn discover_wsl_targets() -> Vec<Host> {
    #[cfg(windows)]
    {
        let Ok(Ok(output)) = timeout(
            Duration::from_secs(5),
            hidden_command("wsl.exe")
                .args(["-l", "-q"])
                .kill_on_drop(true)
                .output(),
        )
        .await
        else {
            return Vec::new();
        };
        if !output.status.success() {
            return Vec::new();
        }
        parse_wsl_list_output(&output.stdout)
            .into_iter()
            .map(wsl_host)
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
        && let Some(home) = std::env::home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(trimmed)
}

fn validate_alias(alias: &str) -> Result<String> {
    let alias = alias.trim();
    if alias.is_empty() {
        bail!("Alias cannot be empty.");
    }
    if alias.len() > 64 {
        bail!("Alias is too long.");
    }
    if alias.eq_ignore_ascii_case(LOCAL_ALIAS) {
        bail!("Alias 'local' is reserved for the built-in local target.");
    }
    if alias.to_ascii_lowercase().starts_with(WSL_PREFIX) {
        bail!("Aliases starting with 'wsl:' are reserved for WSL targets.");
    }
    if alias
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\'))
    {
        bail!("Alias cannot contain spaces, slashes, or control characters.");
    }
    Ok(alias.to_owned())
}

fn validate_non_empty_field(value: &str, name: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() {
        bail!("{name} cannot be empty.");
    }
    if value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("{name} cannot contain spaces or control characters.");
    }
    Ok(value.to_owned())
}

async fn ensure_dir(path: &Path, private: bool) -> Result<()> {
    fs::create_dir_all(path)
        .await
        .with_context(|| format!("Creating directory {}", path.display()))?;
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).await;
    }
    #[cfg(not(unix))]
    let _ = private;
    Ok(())
}

async fn write_atomic(path: &Path, bytes: &[u8], mode: u32, private_parent: bool) -> Result<()> {
    if let Some(parent) = path.parent() {
        ensure_dir(parent, private_parent).await?;
    }
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let write_res: Result<()> = async {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            opts.mode(mode);
        }
        let mut file = opts
            .open(&tmp)
            .await
            .with_context(|| format!("Creating temp file {}", tmp.display()))?;
        file.write_all(bytes).await?;
        file.flush().await?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode)).await?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        fs::rename(&tmp, path)
            .await
            .with_context(|| format!("Writing {}", path.display()))?;
        Ok(())
    }
    .await;
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp).await;
    }
    write_res
}

fn generate_ed25519_keypair() -> Result<(String, String)> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|err| anyhow::anyhow!("CSPRNG failed: {err}"))?;
    let keypair = keys::ssh_key::private::Ed25519Keypair::from_seed(&seed);
    let private_key = keys::PrivateKey::new(
        keys::ssh_key::private::KeypairData::Ed25519(keypair),
        "antigravity-desktop",
    )
    .context("Building Ed25519 SSH private key")?;
    let private_pem = private_key
        .to_openssh(keys::ssh_key::LineEnding::LF)
        .context("Encoding Ed25519 private key")?;
    let public_openssh = private_key
        .public_key()
        .to_openssh()
        .context("Encoding Ed25519 public key")?;
    Ok((private_pem.to_string(), format!("{public_openssh}\n")))
}

pub const APP_IDENTIFIER: &str = "com.zhuandiliba.anticode";
pub const LEGACY_APP_IDENTIFIER: &str = "com.zhuandiliba.antigravitydesktop";
const LEGACY_MIGRATION_MARKER: &str = ".migrated-from-antigravitydesktop";
const MAX_MIGRATION_DEPTH: usize = 32;

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ConfigMigrationReport {
    pub migrated: bool,
    pub already_migrated: bool,
    pub legacy_found: bool,
    pub copied_files: usize,
    pub skipped_existing: usize,
    pub skipped_symlinks: usize,
    pub errors: Vec<String>,
}

fn copy_missing_tree(
    src: &Path,
    dst: &Path,
    depth: usize,
    report: &mut ConfigMigrationReport,
) {
    if depth > MAX_MIGRATION_DEPTH {
        report.errors.push(format!(
            "max migration depth exceeded at {}",
            src.display()
        ));
        return;
    }
    let entries = match std::fs::read_dir(src) {
        Ok(it) => it,
        Err(err) => {
            report
                .errors
                .push(format!("read_dir {}: {err}", src.display()));
            return;
        }
    };
    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(err) => {
                report
                    .errors
                    .push(format!("dir entry in {}: {err}", src.display()));
                continue;
            }
        };
        let name = entry.file_name();
        if name == LEGACY_MIGRATION_MARKER {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        let src_meta = match std::fs::symlink_metadata(&src_path) {
            Ok(m) => m,
            Err(err) => {
                report
                    .errors
                    .push(format!("metadata {}: {err}", src_path.display()));
                continue;
            }
        };
        let ft = src_meta.file_type();
        if ft.is_symlink() {
            report.skipped_symlinks += 1;
            continue;
        }
        if ft.is_dir() {
            let mut created_dir = false;
            match std::fs::symlink_metadata(&dst_path) {
                Ok(dst_meta) => {
                    if !dst_meta.file_type().is_dir() {
                        report.skipped_existing += 1;
                        continue;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    let mut dir_builder = std::fs::DirBuilder::new();
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::DirBuilderExt;
                        dir_builder.mode(0o700);
                    }
                    if let Err(create_err) = dir_builder.create(&dst_path) {
                        if create_err.kind() != std::io::ErrorKind::AlreadyExists {
                            report.errors.push(format!(
                                "create_dir {}: {create_err}",
                                dst_path.display()
                            ));
                            continue;
                        }
                    } else {
                        created_dir = true;
                    }
                }
                Err(err) => {
                    report
                        .errors
                        .push(format!("metadata {}: {err}", dst_path.display()));
                    continue;
                }
            }
            copy_missing_tree(&src_path, &dst_path, depth + 1, report);
            #[cfg(unix)]
            if created_dir {
                use std::os::unix::fs::PermissionsExt;
                let mode = src_meta.permissions().mode() & 0o777;
                if let Err(err) =
                    std::fs::set_permissions(&dst_path, std::fs::Permissions::from_mode(mode))
                {
                    report
                        .errors
                        .push(format!("chmod {}: {err}", dst_path.display()));
                }
            }
            #[cfg(not(unix))]
            let _ = created_dir;
            continue;
        }
        if !ft.is_file() {
            continue;
        }

        let mut src_file = match std::fs::File::open(&src_path) {
            Ok(f) => f,
            Err(err) => {
                report
                    .errors
                    .push(format!("open {}: {err}", src_path.display()));
                continue;
            }
        };
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        let src_mode = {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mode = src_meta.permissions().mode() & 0o777;
            // Start with owner-only subset of source mode so secrets (e.g. 0o600 SSH keys)
            // are never transiently wider than source permissions on disk.
            opts.mode(mode & 0o700);
            mode
        };
        let mut dst_file = match opts.open(&dst_path) {
            Ok(f) => f,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                report.skipped_existing += 1;
                continue;
            }
            Err(err) => {
                report
                    .errors
                    .push(format!("create {}: {err}", dst_path.display()));
                continue;
            }
        };
        if let Err(err) = std::io::copy(&mut src_file, &mut dst_file) {
            drop(dst_file);
            let _ = std::fs::remove_file(&dst_path);
            report
                .errors
                .push(format!("copy {} -> {}: {err}", src_path.display(), dst_path.display()));
            continue;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(err) = dst_file.set_permissions(std::fs::Permissions::from_mode(src_mode)) {
                report
                    .errors
                    .push(format!("chmod {}: {err}", dst_path.display()));
            }
        }
        let _ = dst_file.sync_all();
        report.copied_files += 1;
    }
}

fn strip_path_prefix_flexible(candidate: &str, prefix: &Path) -> Option<PathBuf> {
    if let Ok(rel) = Path::new(candidate).strip_prefix(prefix) {
        return Some(rel.to_path_buf());
    }
    let clean_candidate = candidate
        .strip_prefix(r"\\?\")
        .unwrap_or(candidate)
        .replace('\\', "/");
    let prefix_str = prefix.to_string_lossy();
    let clean_prefix = prefix_str
        .strip_prefix(r"\\?\")
        .unwrap_or(&prefix_str)
        .replace('\\', "/");
    let trimmed_prefix = clean_prefix.trim_end_matches('/');
    if trimmed_prefix.is_empty() {
        return None;
    }
    let matches_prefix = if cfg!(windows) {
        let cand_lower = clean_candidate.to_ascii_lowercase();
        let pref_lower = trimmed_prefix.to_ascii_lowercase();
        cand_lower == pref_lower || cand_lower.starts_with(&format!("{pref_lower}/"))
    } else {
        clean_candidate == trimmed_prefix
            || clean_candidate.starts_with(&format!("{trimmed_prefix}/"))
    };
    if !matches_prefix {
        return None;
    }
    let rest = clean_candidate[trimmed_prefix.len()..].trim_start_matches('/');
    let mut rel = PathBuf::new();
    for seg in rest.split('/').filter(|s| !s.is_empty()) {
        rel.push(seg);
    }
    Some(rel)
}

fn rewrite_migrated_plugin_state(
    state_path: &Path,
    legacy_dir: &Path,
    canon_legacy_dir: Option<&Path>,
    target_dir: &Path,
    canon_target_dir: Option<&Path>,
) -> Result<bool> {
    let raw = std::fs::read_to_string(state_path)
        .with_context(|| format!("read migrated {}", state_path.display()))?;
    let mut doc: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Ok(false),
    };
    let Some(plugins) = doc.get_mut("plugins").and_then(serde_json::Value::as_object_mut) else {
        return Ok(false);
    };

    let target_base = canon_target_dir.unwrap_or(target_dir);
    let mut changed = false;

    for entry in plugins.values_mut() {
        let Some(obj) = entry.as_object_mut() else {
            continue;
        };
        if obj.get("source").and_then(serde_json::Value::as_str) != Some("installed") {
            continue;
        }
        let Some(old_root) = obj.get("rootPath").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let rel = strip_path_prefix_flexible(old_root, legacy_dir).or_else(|| {
            canon_legacy_dir.and_then(|canon| strip_path_prefix_flexible(old_root, canon))
        });
        let Some(rel) = rel else {
            continue;
        };
        let candidate_target = target_base.join(&rel);
        let resolved_target =
            std::fs::canonicalize(&candidate_target).unwrap_or(candidate_target);
        let new_root = resolved_target.to_string_lossy().into_owned();
        if new_root != old_root {
            obj.insert("rootPath".to_owned(), serde_json::Value::String(new_root));
            changed = true;
        }
    }

    if !changed {
        return Ok(false);
    }

    let encoded = serde_json::to_vec_pretty(&doc).context("serialize migrated plugins/state.json")?;
    let tmp_path = state_path.with_extension(format!("json.mig.{}.tmp", Uuid::new_v4()));
    let mut tmp_opts = std::fs::OpenOptions::new();
    tmp_opts.write(true).create_new(true);
    #[cfg(unix)]
    let orig_mode = {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mode = std::fs::metadata(state_path)
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0o600);
        tmp_opts.mode(mode & 0o700);
        mode
    };
    let mut tmp_file = tmp_opts
        .open(&tmp_path)
        .with_context(|| format!("create {}", tmp_path.display()))?;
    if let Err(err) = std::io::Write::write_all(&mut tmp_file, &encoded) {
        drop(tmp_file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err).with_context(|| format!("write {}", tmp_path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = tmp_file.set_permissions(std::fs::Permissions::from_mode(orig_mode)) {
            drop(tmp_file);
            let _ = std::fs::remove_file(&tmp_path);
            return Err(err).with_context(|| format!("chmod {}", tmp_path.display()));
        }
    }
    let _ = tmp_file.sync_all();
    drop(tmp_file);
    #[cfg(windows)]
    if state_path.exists() {
        let _ = std::fs::remove_file(state_path);
    }
    if let Err(err) = std::fs::rename(&tmp_path, state_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err).with_context(|| format!("replace {}", state_path.display()));
    }
    Ok(true)
}

pub fn migrate_legacy_config_dir_between(
    legacy_dir: &Path,
    target_dir: &Path,
) -> ConfigMigrationReport {
    let mut report = ConfigMigrationReport::default();
    let marker_path = target_dir.join(LEGACY_MIGRATION_MARKER);
    if marker_path.exists() {
        report.already_migrated = true;
        return report;
    }
    if legacy_dir == target_dir {
        return report;
    }
    let legacy_is_dir = std::fs::metadata(legacy_dir).is_ok_and(|m| m.is_dir());
    if !legacy_is_dir {
        return report;
    }
    report.legacy_found = true;

    if let Err(err) = std::fs::create_dir_all(target_dir) {
        report
            .errors
            .push(format!("create_dir_all {}: {err}", target_dir.display()));
        return report;
    }
    let canon_legacy = std::fs::canonicalize(legacy_dir).ok();
    let canon_target = std::fs::canonicalize(target_dir).ok();
    if let (Some(a), Some(b)) = (canon_legacy.as_deref(), canon_target.as_deref())
        && a == b
    {
        return report;
    }

    let target_plugin_state = target_dir.join("plugins").join("state.json");
    let plugin_state_existed_before = std::fs::symlink_metadata(&target_plugin_state).is_ok();

    copy_missing_tree(legacy_dir, target_dir, 0, &mut report);

    if !plugin_state_existed_before
        && std::fs::symlink_metadata(&target_plugin_state).is_ok_and(|m| m.file_type().is_file())
        && let Err(err) = rewrite_migrated_plugin_state(
            &target_plugin_state,
            legacy_dir,
            canon_legacy.as_deref(),
            target_dir,
            canon_target.as_deref(),
        )
    {
        report
            .errors
            .push(format!("rewrite plugins/state.json: {err:#}"));
    }

    if report.errors.is_empty() {
        let mut marker_opts = std::fs::OpenOptions::new();
        marker_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            marker_opts.mode(0o600);
        }
        match marker_opts.open(&marker_path) {
            Ok(mut f) => {
                use std::io::Write;
                let _ = f.write_all(b"migrated from com.zhuandiliba.antigravitydesktop\n");
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => {
                report
                    .errors
                    .push(format!("write marker {}: {err}", marker_path.display()));
                return report;
            }
        }
        report.migrated = true;
    }
    report
}

impl SshStore {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            io_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn app_config_dir_for_identifier(identifier: &str) -> Result<PathBuf> {
        #[cfg(target_os = "macos")]
        {
            let home = std::env::home_dir().context("Could not find home directory")?;
            return Ok(home
                .join("Library")
                .join("Application Support")
                .join(identifier));
        }
        #[cfg(target_os = "windows")]
        {
            if let Ok(appdata) = std::env::var("APPDATA")
                && !appdata.is_empty()
            {
                return Ok(PathBuf::from(appdata).join(identifier));
            }
            let home = std::env::home_dir().context("Could not find home directory")?;
            return Ok(home.join("AppData").join("Roaming").join(identifier));
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
                && !xdg.is_empty()
            {
                return Ok(PathBuf::from(xdg).join(identifier));
            }
            let home = std::env::home_dir().context("Could not find home directory")?;
            Ok(home.join(".config").join(identifier))
        }
    }

    pub fn default_app_config_dir() -> Result<PathBuf> {
        Self::app_config_dir_for_identifier(APP_IDENTIFIER)
    }

    pub fn legacy_app_config_dir() -> Result<PathBuf> {
        Self::app_config_dir_for_identifier(LEGACY_APP_IDENTIFIER)
    }

    /// Derives `<parent>/com.zhuandiliba.antigravitydesktop` strictly from `target_dir`'s
    /// parent when `target_dir` ends with `APP_IDENTIFIER`. Returns `None` for non-standard
    /// paths so we never cross-migrate config files into an unrelated directory.
    pub fn legacy_sibling_dir_for(target_dir: &Path) -> Option<PathBuf> {
        if target_dir.file_name().and_then(|n| n.to_str()) == Some(APP_IDENTIFIER) {
            target_dir.parent().map(|p| p.join(LEGACY_APP_IDENTIFIER))
        } else {
            None
        }
    }

    /// Safely copies missing files and subdirectories from the sibling legacy directory
    /// (`<parent>/com.zhuandiliba.antigravitydesktop`) into `target_dir` once without
    /// falling back to `legacy_app_config_dir()`. Used for `app_data_dir()` on Linux.
    pub fn migrate_legacy_sibling_dir(target_dir: &Path) -> ConfigMigrationReport {
        let Some(legacy_dir) = Self::legacy_sibling_dir_for(target_dir) else {
            return ConfigMigrationReport::default();
        };
        migrate_legacy_config_dir_between(&legacy_dir, target_dir)
    }

    /// Safely copies missing files and subdirectories from the legacy
    /// `com.zhuandiliba.antigravitydesktop` config directory into `target_dir` once.
    /// Never overwrites existing files and never deletes the legacy directory.
    pub fn migrate_legacy_config_dir(target_dir: &Path) -> ConfigMigrationReport {
        let legacy_dir = Self::legacy_sibling_dir_for(target_dir)
            .or_else(|| Self::legacy_app_config_dir().ok());

        let Some(legacy_dir) = legacy_dir else {
            return ConfigMigrationReport::default();
        };
        migrate_legacy_config_dir_between(&legacy_dir, target_dir)
    }

    fn settings_path(&self) -> PathBuf {
        self.config_dir.join("settings.json")
    }

    fn hosts_path(&self) -> PathBuf {
        self.config_dir.join("ssh_hosts.json")
    }

    fn ssh_dir(&self) -> PathBuf {
        self.config_dir.join("ssh")
    }

    fn known_hosts_path(&self) -> PathBuf {
        self.ssh_dir().join("known_hosts.json")
    }

    fn app_private_key_path(&self) -> PathBuf {
        self.ssh_dir().join("id_ed25519")
    }

    fn app_public_key_path(&self) -> PathBuf {
        self.ssh_dir().join("id_ed25519.pub")
    }

    pub async fn get_settings(&self) -> Result<AppSettings> {
        let _guard = self.io_lock.lock().await;
        self.read_settings_unlocked().await
    }

    async fn read_settings_unlocked(&self) -> Result<AppSettings> {
        match fs::read(self.settings_path()).await {
            Ok(bytes) => {
                let mut settings: AppSettings =
                    serde_json::from_slice(&bytes).context("Invalid settings.json")?;
                settings.sanitize();
                Ok(settings)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(AppSettings::default()),
            Err(err) => Err(err).context("Reading settings.json"),
        }
    }

    pub async fn save_settings(&self, mut settings: AppSettings) -> Result<AppSettings> {
        let _guard = self.io_lock.lock().await;
        settings.sanitize();
        settings.validate_for_save()?;
        let bytes = serde_json::to_vec_pretty(&settings)?;
        write_atomic(&self.settings_path(), &bytes, 0o644, false).await?;
        Ok(settings)
    }

    pub async fn update_default_target_if_matches(
        &self,
        old_target: &str,
        new_target: &str,
    ) -> Result<()> {
        let _guard = self.io_lock.lock().await;
        let mut settings = self.read_settings_unlocked().await?;
        let mut changed = false;
        if settings.default_target == old_target {
            settings.default_target = new_target.to_owned();
            changed = true;
        }
        if old_target != new_target && new_target != LOCAL_ALIAS {
            if let Some(mode) = settings.host_data_dir_modes.remove(old_target) {
                settings
                    .host_data_dir_modes
                    .insert(new_target.to_owned(), mode);
                changed = true;
            }
            if let Some(proxy) = settings.host_ls_proxies.remove(old_target) {
                settings
                    .host_ls_proxies
                    .insert(new_target.to_owned(), proxy);
                changed = true;
            }
        } else if new_target == LOCAL_ALIAS && old_target != LOCAL_ALIAS {
            if settings.host_data_dir_modes.remove(old_target).is_some() {
                changed = true;
            }
            if settings.host_ls_proxies.remove(old_target).is_some() {
                changed = true;
            }
        }
        if changed {
            let bytes = serde_json::to_vec_pretty(&settings)?;
            write_atomic(&self.settings_path(), &bytes, 0o644, false).await?;
        }
        Ok(())
    }

    async fn read_stored_hosts_unlocked(&self) -> Result<Vec<StoredSshHost>> {
        match fs::read(self.hosts_path()).await {
            Ok(bytes) => serde_json::from_slice(&bytes).context("Invalid ssh_hosts.json"),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(err).context("Reading ssh_hosts.json"),
        }
    }

    async fn write_stored_hosts_unlocked(&self, hosts: &[StoredSshHost]) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(hosts)?;
        write_atomic(&self.hosts_path(), &bytes, 0o600, false).await
    }

    pub async fn scan_local_targets(&self) -> Vec<Host> {
        let mut targets = vec![local_host()];
        targets.extend(discover_wsl_targets().await);
        targets
    }

    pub async fn list_targets(&self) -> Result<Vec<Host>> {
        let mut targets = self.scan_local_targets().await;
        let stored = {
            let _guard = self.io_lock.lock().await;
            self.read_stored_hosts_unlocked().await?
        };
        targets.extend(stored.iter().map(StoredSshHost::to_host));
        Ok(targets)
    }

    pub async fn save_ssh_host(&self, input: SshHostInput) -> Result<Host> {
        let alias = validate_alias(&input.alias)?;
        let hostname = validate_non_empty_field(&input.hostname, "Hostname")?;
        let user = validate_non_empty_field(&input.user, "Username")?;
        if input.port == 0 {
            bail!("Port must be between 1 and 65535.");
        }
        let previous_alias = input
            .previous_alias
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        let _guard = self.io_lock.lock().await;
        let mut hosts = self.read_stored_hosts_unlocked().await?;

        let existing_index = match previous_alias.as_deref() {
            Some(prev) => hosts.iter().position(|h| h.alias == prev),
            None => hosts.iter().position(|h| h.alias == alias),
        };

        // Check for duplicate alias against any other entry
        if hosts.iter().enumerate().any(|(idx, h)| {
            h.alias == alias && existing_index.is_none_or(|existing| existing != idx)
        }) {
            bail!("An SSH host with alias '{alias}' already exists.");
        }

        let existing = existing_index.map(|idx| hosts[idx].clone());

        let (password, private_key_path, passphrase) = match input.auth_method {
            AuthMethod::AppKey => (None, None, None),
            AuthMethod::Password => {
                let incoming = input.password.filter(|s| !s.is_empty());
                let resolved = if input.clear_password {
                    None
                } else {
                    incoming
                        .or_else(|| existing.as_ref().and_then(|e| e.password.clone()))
                        .filter(|s| !s.is_empty())
                };
                (resolved, None, None)
            }
            AuthMethod::PrivateKey => {
                let path = input
                    .private_key_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .context("Private key path is required for private key authentication.")?;
                if path.chars().any(char::is_control) {
                    bail!("Private key path contains invalid characters.");
                }
                let incoming_pass = input.passphrase.filter(|s| !s.is_empty());
                let resolved_pass = incoming_pass
                    .or_else(|| existing.as_ref().and_then(|e| e.passphrase.clone()))
                    .filter(|s| !s.is_empty());
                (None, Some(path.to_owned()), resolved_pass)
            }
        };

        let record = StoredSshHost {
            alias,
            hostname,
            port: input.port,
            user,
            auth_method: input.auth_method,
            password,
            private_key_path,
            passphrase,
        };
        let result = record.to_host();

        if let Some(idx) = existing_index {
            hosts[idx] = record;
        } else {
            hosts.push(record);
        }

        self.write_stored_hosts_unlocked(&hosts).await?;
        Ok(result)
    }

    pub async fn delete_ssh_host(&self, alias: &str) -> Result<()> {
        let alias = alias.trim();
        if alias.eq_ignore_ascii_case(LOCAL_ALIAS)
            || alias.to_ascii_lowercase().starts_with(WSL_PREFIX)
        {
            bail!("Built-in local and WSL targets cannot be deleted.");
        }
        let _guard = self.io_lock.lock().await;
        let mut hosts = self.read_stored_hosts_unlocked().await?;
        let before = hosts.len();
        hosts.retain(|h| h.alias != alias);
        if hosts.len() == before {
            bail!("SSH host '{alias}' does not exist.");
        }
        self.write_stored_hosts_unlocked(&hosts).await
    }

    async fn ensure_app_keypair_unlocked(&self) -> Result<(PathBuf, String)> {
        let priv_path = self.app_private_key_path();
        let pub_path = self.app_public_key_path();
        if fs::try_exists(&priv_path).await.unwrap_or(false)
            && fs::try_exists(&pub_path).await.unwrap_or(false)
        {
            let pub_text = fs::read_to_string(&pub_path)
                .await
                .context("Reading app SSH public key")?;
            let trimmed = pub_text.trim().to_owned();
            if !trimmed.is_empty() && keys::PublicKey::from_openssh(&trimmed).is_ok() {
                return Ok((priv_path, trimmed));
            }
        }
        let (private_pem, public_openssh) = generate_ed25519_keypair()?;
        write_atomic(&priv_path, private_pem.as_bytes(), 0o600, true).await?;
        write_atomic(&pub_path, public_openssh.as_bytes(), 0o644, true).await?;
        Ok((priv_path, public_openssh.trim().to_owned()))
    }

    pub async fn app_public_key(&self) -> Result<String> {
        let _guard = self.io_lock.lock().await;
        let (_, pub_key) = self.ensure_app_keypair_unlocked().await?;
        Ok(pub_key)
    }

    pub async fn regenerate_app_key(&self) -> Result<String> {
        let _guard = self.io_lock.lock().await;
        let (private_pem, public_openssh) = generate_ed25519_keypair()?;
        write_atomic(
            &self.app_private_key_path(),
            private_pem.as_bytes(),
            0o600,
            true,
        )
        .await?;
        write_atomic(
            &self.app_public_key_path(),
            public_openssh.as_bytes(),
            0o644,
            true,
        )
        .await?;
        Ok(public_openssh.trim().to_owned())
    }

    async fn read_known_hosts_unlocked(&self) -> Result<Vec<KnownHostRecord>> {
        match fs::read(self.known_hosts_path()).await {
            Ok(bytes) => serde_json::from_slice(&bytes).context("Invalid known_hosts.json"),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(err).context("Reading known_hosts.json"),
        }
    }

    async fn write_known_hosts_unlocked(&self, records: &[KnownHostRecord]) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(records)?;
        write_atomic(&self.known_hosts_path(), &bytes, 0o600, true).await
    }

    pub async fn list_known_hosts(&self) -> Result<Vec<KnownHostRecord>> {
        let _guard = self.io_lock.lock().await;
        self.read_known_hosts_unlocked().await
    }

    pub async fn trust_host_key(
        &self,
        hostname: &str,
        port: u16,
        public_key: &str,
    ) -> Result<KnownHostRecord> {
        let hostname = validate_non_empty_field(hostname, "Hostname")?;
        if port == 0 {
            bail!("Port must be between 1 and 65535.");
        }
        let parsed = keys::PublicKey::from_openssh(public_key.trim())
            .context("Invalid OpenSSH host public key")?;
        let canonical = parsed
            .to_openssh()
            .context("Encoding OpenSSH host public key")?;
        let record = KnownHostRecord {
            endpoint: endpoint_key(&hostname, port),
            hostname,
            port,
            algorithm: parsed.algorithm().as_str().to_owned(),
            fingerprint: parsed.fingerprint(keys::HashAlg::Sha256).to_string(),
            public_key: canonical,
        };

        let _guard = self.io_lock.lock().await;
        let mut records = self.read_known_hosts_unlocked().await?;
        if let Some(existing) = records.iter_mut().find(|r| r.endpoint == record.endpoint) {
            *existing = record.clone();
        } else {
            records.push(record.clone());
        }
        self.write_known_hosts_unlocked(&records).await?;
        Ok(record)
    }

    pub async fn remove_known_host(&self, endpoint: &str) -> Result<()> {
        let normalized = endpoint.trim().to_ascii_lowercase();
        let _guard = self.io_lock.lock().await;
        let mut records = self.read_known_hosts_unlocked().await?;
        records.retain(|r| r.endpoint.to_ascii_lowercase() != normalized);
        self.write_known_hosts_unlocked(&records).await
    }

    pub async fn resolve_settings(&self, alias: &str) -> Result<SshSettings> {
        let _guard = self.io_lock.lock().await;
        let stored = self
            .read_stored_hosts_unlocked()
            .await?
            .into_iter()
            .find(|h| h.alias == alias)
            .with_context(|| format!("SSH host '{alias}' is not configured."))?;
        let known = self.read_known_hosts_unlocked().await?;
        let endpoint = endpoint_key(&stored.hostname, stored.port);
        let expected_host_key = known
            .into_iter()
            .find(|r| r.endpoint.eq_ignore_ascii_case(&endpoint));

        let auth = match stored.auth_method {
            AuthMethod::AppKey => {
                let (private_key_path, _) = self.ensure_app_keypair_unlocked().await?;
                ResolvedAuth::AppKey { private_key_path }
            }
            AuthMethod::Password => {
                let password = stored.password.clone().filter(|s| !s.is_empty());
                ResolvedAuth::Password { password }
            }
            AuthMethod::PrivateKey => {
                let raw_path = stored
                    .private_key_path
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .context("No private key path configured for this SSH host.")?;
                ResolvedAuth::PrivateKey {
                    path: expand_tilde_path(raw_path),
                    passphrase: stored.passphrase.clone().filter(|s| !s.is_empty()),
                }
            }
        };

        Ok(SshSettings {
            host: stored.to_host(),
            auth,
            expected_host_key,
        })
    }

    pub async fn resolve_target(&self, alias: &str) -> Result<ResolvedTarget> {
        if alias == LOCAL_ALIAS {
            return Ok(ResolvedTarget {
                host: local_host(),
                transport: TargetTransport::Local,
            });
        }
        if let Some(distro) = alias.strip_prefix(WSL_PREFIX) {
            #[cfg(not(windows))]
            {
                let _ = distro;
                bail!("WSL targets are only available on Windows.");
            }
            #[cfg(windows)]
            {
                let discovered = discover_wsl_targets().await;
                let host = discovered
                    .into_iter()
                    .find(|h| h.wsl_distro.as_deref() == Some(distro))
                    .with_context(|| format!("WSL distribution '{distro}' was not found."))?;
                return Ok(ResolvedTarget {
                    host,
                    transport: TargetTransport::Wsl {
                        distro: distro.to_owned(),
                    },
                });
            }
        }
        let settings = self.resolve_settings(alias).await?;
        Ok(ResolvedTarget {
            host: settings.host.clone(),
            transport: TargetTransport::Ssh(Box::new(settings)),
        })
    }

    pub async fn test_ssh_host(&self, alias: &str) -> Result<String> {
        let settings = self.resolve_settings(alias).await?;
        let ssh = acquire_shared_handle(&settings).await?;
        let (code, stdout, stderr) = timeout(SSH_CONNECT_TIMEOUT, exec_output(&ssh, "uname -sm"))
            .await
            .context("Timed out running SSH connectivity test")??;
        if code != 0 {
            let err = stderr.trim();
            if err.is_empty() {
                bail!("Remote command exited with status {code}.");
            }
            bail!("Remote command failed: {err}");
        }
        Ok(stdout.trim().to_owned())
    }
}

/// Whitelist registry mapping `(ssh_hostname, ssh_port, remote_listen_port) -> local_target_port`
/// for authenticated `russh` reverse port forwards (`server_channel_open_forwarded_tcpip`).
#[derive(Default)]
pub struct ReverseForwardRegistry {
    routes: std::sync::RwLock<std::collections::HashMap<(String, u16, u16), u16>>,
}

impl ReverseForwardRegistry {
    pub fn register(&self, hostname: &str, ssh_port: u16, remote_port: u16, local_port: u16) {
        if let Ok(mut guard) = self.routes.write() {
            guard.insert((hostname.to_owned(), ssh_port, remote_port), local_port);
        }
    }

    pub fn unregister(&self, hostname: &str, ssh_port: u16, remote_port: u16) {
        if let Ok(mut guard) = self.routes.write() {
            guard.remove(&(hostname.to_owned(), ssh_port, remote_port));
        }
    }

    pub fn lookup(&self, hostname: &str, ssh_port: u16, remote_port: u16) -> Option<u16> {
        self.routes
            .read()
            .ok()
            .and_then(|guard| guard.get(&(hostname.to_owned(), ssh_port, remote_port)).copied())
    }
}

static GLOBAL_REVERSE_FORWARD_REGISTRY: std::sync::OnceLock<Arc<ReverseForwardRegistry>> =
    std::sync::OnceLock::new();

pub fn global_reverse_forward_registry() -> Arc<ReverseForwardRegistry> {
    Arc::clone(
        GLOBAL_REVERSE_FORWARD_REGISTRY.get_or_init(|| Arc::new(ReverseForwardRegistry::default())),
    )
}

pub struct VerifyHost {
    hostname: String,
    port: u16,
    expected: Option<KnownHostRecord>,
    reverse_forwards: Arc<ReverseForwardRegistry>,
}

impl VerifyHost {
    pub fn new(hostname: String, port: u16, expected: Option<KnownHostRecord>) -> Self {
        Self {
            hostname,
            port,
            expected,
            reverse_forwards: global_reverse_forward_registry(),
        }
    }

    pub fn verify_key(&self, key: &keys::PublicKey) -> Result<bool> {
        let algorithm = key.algorithm().as_str().to_owned();
        let fingerprint = key.fingerprint(keys::HashAlg::Sha256).to_string();
        let public_key = key
            .to_openssh()
            .context("Encoding remote SSH host public key")?;

        if let Some(expected) = &self.expected {
            let saved = keys::PublicKey::from_openssh(&expected.public_key)
                .context("Parsing stored known_hosts public key")?;
            if saved.key_data() == key.key_data() {
                return Ok(true);
            }
            let prompt = HostKeyPrompt {
                hostname: self.hostname.clone(),
                port: self.port,
                algorithm,
                fingerprint,
                public_key,
                previous_fingerprint: Some(expected.fingerprint.clone()),
            };
            bail!(
                "{HOST_KEY_CHANGED_PREFIX}{}",
                serde_json::to_string(&prompt)?
            );
        }

        let prompt = HostKeyPrompt {
            hostname: self.hostname.clone(),
            port: self.port,
            algorithm,
            fingerprint,
            public_key,
            previous_fingerprint: None,
        };
        bail!(
            "{HOST_KEY_UNKNOWN_PREFIX}{}",
            serde_json::to_string(&prompt)?
        );
    }
}

impl client::Handler for VerifyHost {
    type Error = anyhow::Error;

    async fn check_server_key(&mut self, key: &keys::PublicKeyOrCertificate) -> Result<bool> {
        let keys::PublicKeyOrCertificate::PublicKey { key, .. } = key else {
            bail!("SSH host certificates are not supported in this version.");
        };
        self.verify_key(key)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<()> {
        let is_loopback_addr = matches!(
            connected_address.trim(),
            "127.0.0.1" | "localhost" | "::1" | ""
        );
        let target_port = if is_loopback_addr && connected_port <= u16::MAX as u32 {
            self.reverse_forwards
                .lookup(&self.hostname, self.port, connected_port as u16)
        } else {
            None
        };
        let Some(local_port) = target_port else {
            // Dropping `reply` declines unauthorized forwarded channels automatically.
            drop(reply);
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(async move {
            if let Ok(mut local) = tokio::net::TcpStream::connect(("127.0.0.1", local_port)).await
            {
                let mut stream = channel.into_stream();
                let _ = tokio::io::copy_bidirectional(&mut local, &mut stream).await;
            }
        });
        Ok(())
    }
}

fn preferred_host_keys(pinned: Option<keys::Algorithm>) -> russh::Preferred {
    let mut preferred = russh::Preferred::default();
    if let Some(pin) = pinned {
        let filtered: Vec<_> = preferred
            .key
            .iter()
            .filter(|algorithm| {
                pin == **algorithm
                    || matches!(pin, keys::Algorithm::Rsa { .. })
                        && matches!(algorithm, keys::Algorithm::Rsa { .. })
            })
            .cloned()
            .collect();
        if !filtered.is_empty() {
            preferred.key = Cow::Owned(filtered);
        }
    }
    preferred
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshAuthPromptField {
    pub prompt: String,
    pub echo: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshAuthPromptEvent {
    pub request_id: String,
    pub host_alias: String,
    pub hostname: String,
    pub port: u16,
    pub user: String,
    pub round: u32,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<SshAuthPromptField>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshAuthPromptClosedEvent {
    pub request_id: String,
    pub reason: String,
}

/// Wrapper for one-time interactive SSH authentication responses (passwords / OTPs).
/// Intentionally does not implement `Debug` or `Display` and zeroes all bytes on drop
/// so OTPs never leak into logs or persist beyond the active authentication round.
pub struct SensitiveAnswers(Vec<String>);

impl SensitiveAnswers {
    pub fn new(answers: Vec<String>) -> Self {
        Self(answers)
    }

    pub fn into_normalized(mut self, expected_len: usize) -> Vec<String> {
        let mut out = Vec::with_capacity(expected_len);
        for item in self.0.iter_mut().take(expected_len) {
            out.push(std::mem::take(item));
        }
        while out.len() < expected_len {
            out.push(String::new());
        }
        out
    }
}

impl Drop for SensitiveAnswers {
    fn drop(&mut self) {
        for item in &mut self.0 {
            // SAFETY: Overwriting every byte with 0x00 yields valid UTF-8, and `clear()`
            // resets length to 0 immediately afterward before deallocation.
            unsafe {
                for byte in item.as_bytes_mut() {
                    std::ptr::write_volatile(byte, 0);
                }
            }
            item.clear();
        }
        self.0.clear();
    }
}

pub enum SshAuthReply {
    Submit(SensitiveAnswers),
    Cancel,
}

pub type SshAuthEventEmitter = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

#[derive(Default)]
pub struct SshAuthBroker {
    emitter: std::sync::RwLock<Option<SshAuthEventEmitter>>,
    pending: std::sync::Mutex<HashMap<String, tokio::sync::oneshot::Sender<SshAuthReply>>>,
}

impl SshAuthBroker {
    pub fn set_emitter(&self, emitter: SshAuthEventEmitter) {
        if let Ok(mut guard) = self.emitter.write() {
            *guard = Some(emitter);
        }
    }

    fn emit(&self, event: &str, payload: serde_json::Value) -> bool {
        let emitter = self.emitter.read().ok().and_then(|guard| guard.clone());
        if let Some(cb) = emitter {
            cb(event, payload);
            true
        } else {
            false
        }
    }

    pub fn respond(&self, request_id: &str, reply: SshAuthReply) -> bool {
        let tx = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(request_id.trim());
        match tx {
            Some(sender) => sender.send(reply).is_ok(),
            None => false,
        }
    }

    pub fn cancel_all(&self) {
        let drained: Vec<(String, tokio::sync::oneshot::Sender<SshAuthReply>)> = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .collect();
        for (request_id, sender) in drained {
            let _ = sender.send(SshAuthReply::Cancel);
            if let Ok(payload) = serde_json::to_value(SshAuthPromptClosedEvent {
                request_id,
                reason: "cancelled".to_owned(),
            }) {
                self.emit(SSH_AUTH_PROMPT_CLOSED_EVENT, payload);
            }
        }
    }

    pub async fn request_answers(
        &self,
        request: SshAuthPromptEvent,
        wait_timeout: Duration,
    ) -> Result<SshAuthReply> {
        let request_id = request.request_id.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(request_id.clone(), tx);

        struct PendingPromptGuard<'a> {
            broker: &'a SshAuthBroker,
            request_id: String,
            reason: &'static str,
        }

        impl Drop for PendingPromptGuard<'_> {
            fn drop(&mut self) {
                self.broker
                    .pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&self.request_id);
                if let Ok(payload) = serde_json::to_value(SshAuthPromptClosedEvent {
                    request_id: self.request_id.clone(),
                    reason: self.reason.to_owned(),
                }) {
                    self.broker.emit(SSH_AUTH_PROMPT_CLOSED_EVENT, payload);
                }
            }
        }

        let mut guard = PendingPromptGuard {
            broker: self,
            request_id,
            reason: "aborted",
        };

        let payload = serde_json::to_value(&request)?;
        if !self.emit(SSH_AUTH_PROMPT_EVENT, payload) {
            guard.reason = "unavailable";
            bail!("当前环境无法显示 SSH 交互式认证提示，无法完成一次性验证码输入。");
        }

        match timeout(wait_timeout, rx).await {
            Ok(Ok(reply)) => {
                guard.reason = match reply {
                    SshAuthReply::Submit(_) => "completed",
                    SshAuthReply::Cancel => "cancelled",
                };
                Ok(reply)
            }
            Ok(Err(_)) => {
                guard.reason = "cancelled";
                Ok(SshAuthReply::Cancel)
            }
            Err(_) => {
                guard.reason = "timeout";
                bail!(
                    "等待 SSH 交互式认证超时（{} 秒）。",
                    wait_timeout.as_secs()
                );
            }
        }
    }
}

static GLOBAL_SSH_AUTH_BROKER: std::sync::OnceLock<Arc<SshAuthBroker>> = std::sync::OnceLock::new();

pub fn global_auth_broker() -> Arc<SshAuthBroker> {
    Arc::clone(GLOBAL_SSH_AUTH_BROKER.get_or_init(|| Arc::new(SshAuthBroker::default())))
}

fn supports_keyboard_interactive(methods: &MethodSet) -> bool {
    methods.contains(&MethodKind::KeyboardInteractive)
}

fn supports_password_method(methods: &MethodSet) -> bool {
    methods.contains(&MethodKind::Password)
}

/// Strictly decides whether a single-field hidden `keyboard-interactive` prompt is clearly
/// asking for the static account password (and definitely NOT an OTP / 2FA challenge).
pub fn should_auto_fill_password_prompt(
    name: &str,
    instructions: &str,
    prompts: &[SshAuthPromptField],
) -> bool {
    if prompts.len() != 1 || prompts[0].echo {
        return false;
    }
    let prompt_lower = prompts[0].prompt.trim().to_ascii_lowercase();
    if prompt_lower.is_empty() {
        return false;
    }
    let combined = format!(
        "{}\n{}\n{}",
        name.trim().to_ascii_lowercase(),
        instructions.trim().to_ascii_lowercase(),
        prompt_lower
    );
    const OTP_MARKERS: [&str; 22] = [
        "otp",
        "one-time",
        "one time",
        "verification",
        "authenticator",
        "totp",
        "hotp",
        "2fa",
        "mfa",
        "token",
        "code",
        "passcode",
        "pin",
        "duo",
        "yubikey",
        "captcha",
        "challenge",
        "second factor",
        "验证码",
        "动态",
        "令牌",
        "口令",
    ];
    if OTP_MARKERS.iter().any(|marker| combined.contains(marker)) {
        return false;
    }
    prompt_lower.contains("password")
        || prompt_lower.contains("passphrase")
        || prompt_lower.contains("密码")
}

pub fn merge_prompt_instructions(banner: &[String], current: &str) -> String {
    let mut parts: Vec<&str> = banner
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let trimmed = current.trim();
    if !trimmed.is_empty() && !parts.contains(&trimmed) {
        parts.push(trimmed);
    }
    parts.join("\n\n")
}

async fn authenticate_keyboard_interactive_flow(
    ssh: &mut client::Handle<VerifyHost>,
    host: &Host,
    mut auto_password: Option<&str>,
    broker: &SshAuthBroker,
) -> Result<()> {
    let mut current = timeout(
        SSH_CONNECT_TIMEOUT,
        ssh.authenticate_keyboard_interactive_start(&host.user, None::<String>),
    )
    .await
    .context("Timed out starting SSH keyboard-interactive authentication")??;

    let mut pending_banner: Vec<String> = Vec::new();
    let mut user_round: u32 = 0;

    for _step in 0..MAX_KBD_INTERACTIVE_ROUNDS {
        match current {
            client::KeyboardInteractiveAuthResponse::Success => return Ok(()),
            client::KeyboardInteractiveAuthResponse::Failure {
                remaining_methods,
                partial_success,
            } => {
                if partial_success && supports_keyboard_interactive(&remaining_methods) {
                    current = timeout(
                        SSH_CONNECT_TIMEOUT,
                        ssh.authenticate_keyboard_interactive_start(&host.user, None::<String>),
                    )
                    .await
                    .context("Timed out continuing SSH keyboard-interactive authentication")??;
                    continue;
                }
                bail!(
                    "SSH 交互式认证失败（{}），请检查验证码或凭据后重试。",
                    host.alias
                );
            }
            client::KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                if prompts.is_empty() {
                    if !name.trim().is_empty() {
                        pending_banner.push(name.trim().to_owned());
                    }
                    if !instructions.trim().is_empty() {
                        pending_banner.push(instructions.trim().to_owned());
                    }
                    current = timeout(
                        SSH_CONNECT_TIMEOUT,
                        ssh.authenticate_keyboard_interactive_respond(Vec::new()),
                    )
                    .await
                    .context("Timed out acknowledging SSH authentication notice")??;
                    continue;
                }

                let fields: Vec<SshAuthPromptField> = prompts
                    .into_iter()
                    .map(|p| SshAuthPromptField {
                        prompt: p.prompt,
                        echo: p.echo,
                    })
                    .collect();

                let merged_instructions = merge_prompt_instructions(&pending_banner, &instructions);
                pending_banner.clear();

                if let Some(saved_pw) = auto_password
                    && should_auto_fill_password_prompt(&name, &merged_instructions, &fields)
                {
                    auto_password = None;
                    current = timeout(
                        SSH_CONNECT_TIMEOUT,
                        ssh.authenticate_keyboard_interactive_respond(vec![saved_pw.to_owned()]),
                    )
                    .await
                    .context("Timed out submitting SSH password response")??;
                    continue;
                }

                user_round += 1;
                let request = SshAuthPromptEvent {
                    request_id: Uuid::new_v4().to_string(),
                    host_alias: host.alias.clone(),
                    hostname: host.hostname.clone(),
                    port: host.port,
                    user: host.user.clone(),
                    round: user_round,
                    name,
                    instructions: merged_instructions,
                    prompts: fields,
                };
                let expected_len = request.prompts.len();
                match broker
                    .request_answers(request, SSH_INTERACTIVE_ROUND_TIMEOUT)
                    .await?
                {
                    SshAuthReply::Cancel => {
                        let _ = ssh
                            .disconnect(russh::Disconnect::ByApplication, "", "en")
                            .await;
                        bail!("{SSH_AUTH_CANCELLED_MESSAGE}");
                    }
                    SshAuthReply::Submit(answers) => {
                        let response_vec = answers.into_normalized(expected_len);
                        current = timeout(
                            SSH_CONNECT_TIMEOUT,
                            ssh.authenticate_keyboard_interactive_respond(response_vec),
                        )
                        .await
                        .context("Timed out verifying SSH interactive authentication response")??;
                    }
                }
            }
        }
    }

    let _ = ssh
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;
    bail!("SSH 交互式认证轮次过多，已中止连接。");
}

pub async fn connect(settings: SshSettings) -> Result<client::Handle<VerifyHost>> {
    let broker = global_auth_broker();
    connect_with_broker(settings, &broker).await
}

pub async fn connect_with_broker(
    settings: SshSettings,
    broker: &SshAuthBroker,
) -> Result<client::Handle<VerifyHost>> {
    let host = settings.host;
    let pinned_algorithm = settings
        .expected_host_key
        .as_ref()
        .and_then(|record| keys::PublicKey::from_openssh(&record.public_key).ok())
        .map(|key| key.algorithm());
    let preferred = preferred_host_keys(pinned_algorithm);
    let verifier = VerifyHost::new(host.hostname.clone(), host.port, settings.expected_host_key);
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(25)),
        preferred,
        ..Default::default()
    };
    let mut ssh = timeout(
        SSH_CONNECT_TIMEOUT,
        Box::pin(client::connect(
            Arc::new(config),
            (host.hostname.as_str(), host.port),
            verifier,
        )),
    )
    .await
    .context("Timed out connecting to SSH host")?
    .map_err(|err| wrap_preserving_host_key(err, format!("Connecting to {}", host.alias)))?;

    let rsa_hash = timeout(SSH_CONNECT_TIMEOUT, ssh.best_supported_rsa_hash())
        .await
        .context("Timed out negotiating SSH key algorithms")??
        .flatten();
    match settings.auth {
        ResolvedAuth::AppKey { private_key_path } => {
            let key = keys::load_secret_key(&private_key_path, None)
                .context("Loading software-managed SSH private key")?;
            let key = keys::PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash);
            match timeout(
                SSH_CONNECT_TIMEOUT,
                ssh.authenticate_publickey(&host.user, key),
            )
            .await
            .context("Timed out authenticating with SSH key")??
            {
                client::AuthResult::Success => return Ok(ssh),
                client::AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                } if partial_success && supports_keyboard_interactive(&remaining_methods) => {
                    authenticate_keyboard_interactive_flow(&mut ssh, &host, None, broker).await?;
                    return Ok(ssh);
                }
                client::AuthResult::Failure { .. } => {}
            }
            bail!(
                "SSH key authentication for {} failed. Make sure the app's Ed25519 public key is added to remote ~/.ssh/authorized_keys.",
                host.alias
            );
        }
        ResolvedAuth::Password { password } => {
            if let Some(saved_password) = password.as_deref() {
                match timeout(
                    SSH_CONNECT_TIMEOUT,
                    ssh.authenticate_password(&host.user, saved_password),
                )
                .await
                .context("Timed out authenticating with SSH password")??
                {
                    client::AuthResult::Success => return Ok(ssh),
                    client::AuthResult::Failure {
                        remaining_methods,
                        partial_success,
                    } if partial_success && supports_keyboard_interactive(&remaining_methods) => {
                        // Password already passed; next factor MUST come from the user (e.g. OTP).
                        authenticate_keyboard_interactive_flow(&mut ssh, &host, None, broker)
                            .await?;
                        return Ok(ssh);
                    }
                    client::AuthResult::Failure {
                        remaining_methods,
                        partial_success: false,
                    } if supports_keyboard_interactive(&remaining_methods) => {
                        // Server may disable `password` in favor of PAM `keyboard-interactive`
                        // (single-round password or multi-round password + OTP).
                        authenticate_keyboard_interactive_flow(
                            &mut ssh,
                            &host,
                            Some(saved_password),
                            broker,
                        )
                        .await?;
                        return Ok(ssh);
                    }
                    client::AuthResult::Failure { .. } => {}
                }
                bail!(
                    "SSH password authentication for {} failed. Check username and password.",
                    host.alias
                );
            }

            // No saved password: drive interactive authentication (supports multi-round password + OTP,
            // and falls back to an interactive password prompt if the server only accepts `password`).
            let start = timeout(
                SSH_CONNECT_TIMEOUT,
                ssh.authenticate_keyboard_interactive_start(&host.user, None::<String>),
            )
            .await
            .context("Timed out starting SSH interactive authentication")??;

            match start {
                client::KeyboardInteractiveAuthResponse::Success => return Ok(ssh),
                client::KeyboardInteractiveAuthResponse::Failure {
                    remaining_methods,
                    partial_success: false,
                } if !supports_keyboard_interactive(&remaining_methods)
                    && supports_password_method(&remaining_methods) =>
                {
                    let request = SshAuthPromptEvent {
                        request_id: Uuid::new_v4().to_string(),
                        host_alias: host.alias.clone(),
                        hostname: host.hostname.clone(),
                        port: host.port,
                        user: host.user.clone(),
                        round: 1,
                        name: String::new(),
                        instructions: String::new(),
                        prompts: vec![SshAuthPromptField {
                            prompt: format!("{}@{}'s password:", host.user, host.hostname),
                            echo: false,
                        }],
                    };
                    match broker
                        .request_answers(request, SSH_INTERACTIVE_ROUND_TIMEOUT)
                        .await?
                    {
                        SshAuthReply::Cancel => {
                            let _ = ssh
                                .disconnect(russh::Disconnect::ByApplication, "", "en")
                                .await;
                            bail!("{SSH_AUTH_CANCELLED_MESSAGE}");
                        }
                        SshAuthReply::Submit(answers) => {
                            let mut response_vec = answers.into_normalized(1);
                            let entered = std::mem::take(&mut response_vec[0]);
                            let auth_res = timeout(
                                SSH_CONNECT_TIMEOUT,
                                ssh.authenticate_password(&host.user, &entered),
                            )
                            .await
                            .context("Timed out authenticating with SSH password")??;
                            // Clear entered password immediately before continuing.
                            drop(SensitiveAnswers::new(vec![entered]));
                            match auth_res {
                                client::AuthResult::Success => return Ok(ssh),
                                client::AuthResult::Failure {
                                    remaining_methods,
                                    partial_success,
                                } if partial_success
                                    && supports_keyboard_interactive(&remaining_methods) =>
                                {
                                    authenticate_keyboard_interactive_flow(
                                        &mut ssh, &host, None, broker,
                                    )
                                    .await?;
                                    return Ok(ssh);
                                }
                                client::AuthResult::Failure { .. } => {
                                    bail!(
                                        "SSH password authentication for {} failed. Check username and password.",
                                        host.alias
                                    );
                                }
                            }
                        }
                    }
                }
                client::KeyboardInteractiveAuthResponse::Failure { .. } => {
                    bail!(
                        "SSH 交互式认证失败（{}），请检查服务器认证方式配置。",
                        host.alias
                    );
                }
                first_info @ client::KeyboardInteractiveAuthResponse::InfoRequest { .. } => {
                    let mut current = first_info;
                    let mut pending_banner: Vec<String> = Vec::new();
                    let mut user_round: u32 = 0;
                    for _step in 0..MAX_KBD_INTERACTIVE_ROUNDS {
                        match current {
                            client::KeyboardInteractiveAuthResponse::Success => return Ok(ssh),
                            client::KeyboardInteractiveAuthResponse::Failure {
                                remaining_methods,
                                partial_success,
                            } => {
                                if partial_success
                                    && supports_keyboard_interactive(&remaining_methods)
                                {
                                    current = timeout(
                                        SSH_CONNECT_TIMEOUT,
                                        ssh.authenticate_keyboard_interactive_start(
                                            &host.user,
                                            None::<String>,
                                        ),
                                    )
                                    .await
                                    .context("Timed out continuing SSH interactive authentication")??;
                                    continue;
                                }
                                bail!(
                                    "SSH 交互式认证失败（{}），请检查验证码或凭据后重试。",
                                    host.alias
                                );
                            }
                            client::KeyboardInteractiveAuthResponse::InfoRequest {
                                name,
                                instructions,
                                prompts,
                            } => {
                                if prompts.is_empty() {
                                    if !name.trim().is_empty() {
                                        pending_banner.push(name.trim().to_owned());
                                    }
                                    if !instructions.trim().is_empty() {
                                        pending_banner.push(instructions.trim().to_owned());
                                    }
                                    current = timeout(
                                        SSH_CONNECT_TIMEOUT,
                                        ssh.authenticate_keyboard_interactive_respond(Vec::new()),
                                    )
                                    .await
                                    .context("Timed out acknowledging SSH authentication notice")??;
                                    continue;
                                }
                                let fields: Vec<SshAuthPromptField> = prompts
                                    .into_iter()
                                    .map(|p| SshAuthPromptField {
                                        prompt: p.prompt,
                                        echo: p.echo,
                                    })
                                    .collect();
                                let merged_instructions =
                                    merge_prompt_instructions(&pending_banner, &instructions);
                                pending_banner.clear();
                                user_round += 1;
                                let request = SshAuthPromptEvent {
                                    request_id: Uuid::new_v4().to_string(),
                                    host_alias: host.alias.clone(),
                                    hostname: host.hostname.clone(),
                                    port: host.port,
                                    user: host.user.clone(),
                                    round: user_round,
                                    name,
                                    instructions: merged_instructions,
                                    prompts: fields,
                                };
                                let expected_len = request.prompts.len();
                                match broker
                                    .request_answers(request, SSH_INTERACTIVE_ROUND_TIMEOUT)
                                    .await?
                                {
                                    SshAuthReply::Cancel => {
                                        let _ = ssh
                                            .disconnect(russh::Disconnect::ByApplication, "", "en")
                                            .await;
                                        bail!("{SSH_AUTH_CANCELLED_MESSAGE}");
                                    }
                                    SshAuthReply::Submit(answers) => {
                                        let response_vec = answers.into_normalized(expected_len);
                                        current = timeout(
                                            SSH_CONNECT_TIMEOUT,
                                            ssh.authenticate_keyboard_interactive_respond(
                                                response_vec,
                                            ),
                                        )
                                        .await
                                        .context(
                                            "Timed out verifying SSH interactive authentication response",
                                        )??;
                                    }
                                }
                            }
                        }
                    }
                    let _ = ssh
                        .disconnect(russh::Disconnect::ByApplication, "", "en")
                        .await;
                    bail!("SSH 交互式认证轮次过多，已中止连接。");
                }
            }
        }
        ResolvedAuth::PrivateKey { path, passphrase } => {
            let key = keys::load_secret_key(&path, passphrase.as_deref()).with_context(|| {
                format!(
                    "Loading private key {} (check path and passphrase)",
                    path.display()
                )
            })?;
            let key = keys::PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash);
            match timeout(
                SSH_CONNECT_TIMEOUT,
                ssh.authenticate_publickey(&host.user, key),
            )
            .await
            .context("Timed out authenticating with SSH private key")??
            {
                client::AuthResult::Success => return Ok(ssh),
                client::AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                } if partial_success && supports_keyboard_interactive(&remaining_methods) => {
                    authenticate_keyboard_interactive_flow(&mut ssh, &host, None, broker).await?;
                    return Ok(ssh);
                }
                client::AuthResult::Failure { .. } => {}
            }
            bail!(
                "SSH private key authentication for {} failed. Check the key file and remote authorized_keys.",
                host.alias
            );
        }
    }
}

const POOL_MAX_SESSIONS: usize = 8;
const POOL_IDLE: Duration = Duration::from_secs(120);

struct PooledConnection {
    handle: Arc<client::Handle<VerifyHost>>,
    slots: Arc<tokio::sync::Semaphore>,
    last_used: Arc<std::sync::Mutex<std::time::Instant>>,
    pinned_count: Arc<AtomicUsize>,
}

type PoolSlot = Arc<Mutex<Option<PooledConnection>>>;

static SHELL_POOL: std::sync::LazyLock<
    std::sync::Mutex<HashMap<String, PoolSlot>>,
> = std::sync::LazyLock::new(Default::default);

/// A session channel on a shared SSH connection. Dropping it frees the slot.
pub(crate) struct PooledChannel {
    pub channel: russh::Channel<client::Msg>,
    _slot: Option<tokio::sync::OwnedSemaphorePermit>,
    _dedicated: Option<client::Handle<VerifyHost>>,
}

/// Pinned lease on a pooled SSH connection (used by the primary Remote LS session so
/// file/Git/terminal/LS operations share the same authenticated connection without re-prompting OTP).
pub(crate) struct PinnedSshHandle {
    handle: Arc<client::Handle<VerifyHost>>,
    pool_key: String,
    pinned_count: Arc<AtomicUsize>,
    released: AtomicBool,
}

impl PinnedSshHandle {
    pub fn handle(&self) -> &Arc<client::Handle<VerifyHost>> {
        &self.handle
    }

    pub fn unpin(&self) {
        if !self.released.swap(true, Ordering::AcqRel) {
            self.pinned_count.fetch_sub(1, Ordering::AcqRel);
        }
    }

    pub async fn close_and_evict(&self) {
        self.unpin();
        evict_matching_handle(&self.pool_key, &self.handle).await;
        let _ = self
            .handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }

    pub fn schedule_close_and_evict(&self) {
        self.unpin();
        let key = self.pool_key.clone();
        let handle = Arc::clone(&self.handle);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                evict_matching_handle(&key, &handle).await;
                let _ = handle
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
            });
        }
    }
}

impl Drop for PinnedSshHandle {
    fn drop(&mut self) {
        self.unpin();
    }
}

fn pool_key(settings: &SshSettings) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(settings.host.hostname.as_bytes());
    hasher.update([0]);
    hasher.update(settings.host.port.to_le_bytes());
    hasher.update([0]);
    hasher.update(settings.host.user.as_bytes());
    hasher.update([0]);
    match &settings.auth {
        ResolvedAuth::AppKey { private_key_path } => {
            hasher.update(b"appKey:");
            hasher.update(private_key_path.to_string_lossy().as_bytes());
        }
        ResolvedAuth::Password { password } => {
            hasher.update(b"password:");
            if let Some(pw) = password {
                hasher.update([1]);
                hasher.update(pw.as_bytes());
            } else {
                hasher.update([0]);
            }
        }
        ResolvedAuth::PrivateKey { path, passphrase } => {
            hasher.update(b"privateKey:");
            hasher.update(path.to_string_lossy().as_bytes());
            hasher.update([0]);
            if let Some(pass) = passphrase {
                hasher.update([1]);
                hasher.update(pass.as_bytes());
            } else {
                hasher.update([0]);
            }
        }
    }
    hasher.update([0]);
    if let Some(known) = &settings.expected_host_key {
        hasher.update(known.endpoint.as_bytes());
        hasher.update([0]);
        hasher.update(known.fingerprint.as_bytes());
    }
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn get_or_create_slot(key: &str) -> PoolSlot {
    SHELL_POOL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(key.to_owned())
        .or_default()
        .clone()
}

async fn evict_matching_handle(key: &str, handle: &Arc<client::Handle<VerifyHost>>) {
    let slot = SHELL_POOL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(key)
        .cloned();
    let Some(slot) = slot else {
        return;
    };
    let mut guard = slot.lock().await;
    if guard
        .as_ref()
        .is_some_and(|conn| Arc::ptr_eq(&conn.handle, handle))
    {
        *guard = None;
        drop(guard);
        let mut pool = SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
        if pool.get(key).is_some_and(|s| Arc::strong_count(s) <= 2) {
            pool.remove(key);
        }
    }
}

pub async fn evict_pooled_connection(settings: &SshSettings) {
    let key = pool_key(settings);
    let slot = SHELL_POOL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned();
    let Some(slot) = slot else {
        return;
    };
    let removed = {
        let mut guard = slot.lock().await;
        guard.take()
    };
    {
        let mut pool = SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
        if pool.get(&key).is_some_and(|s| Arc::strong_count(s) <= 2) {
            pool.remove(&key);
        }
    }
    if let Some(conn) = removed {
        let _ = conn
            .handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }
}

async fn ensure_pooled_connection(
    settings: &SshSettings,
    pin: bool,
) -> Result<(
    String,
    Arc<client::Handle<VerifyHost>>,
    Arc<tokio::sync::Semaphore>,
    Arc<std::sync::Mutex<std::time::Instant>>,
    Arc<AtomicUsize>,
)> {
    let key = pool_key(settings);
    let slot = get_or_create_slot(&key);
    let mut guard = slot.lock().await;
    if guard.as_ref().is_some_and(|conn| conn.handle.is_closed()) {
        *guard = None;
    }
    if guard.is_none() {
        let conn = PooledConnection {
            handle: Arc::new(Box::pin(connect(settings.clone())).await?),
            slots: Arc::new(tokio::sync::Semaphore::new(POOL_MAX_SESSIONS)),
            last_used: Arc::new(std::sync::Mutex::new(std::time::Instant::now())),
            pinned_count: Arc::new(AtomicUsize::new(0)),
        };
        spawn_pool_reaper(key.clone(), slot.clone(), &conn);
        *guard = Some(conn);
    }
    let conn = guard.as_ref().expect("pooled connection was just set");
    *conn.last_used.lock().unwrap_or_else(|e| e.into_inner()) = std::time::Instant::now();
    if pin {
        conn.pinned_count.fetch_add(1, Ordering::AcqRel);
    }
    Ok((
        key,
        conn.handle.clone(),
        conn.slots.clone(),
        conn.last_used.clone(),
        conn.pinned_count.clone(),
    ))
}

/// Acquires (or creates) a shared SSH connection in the host pool.
pub(crate) async fn acquire_shared_handle(
    settings: &SshSettings,
) -> Result<Arc<client::Handle<VerifyHost>>> {
    let (_, handle, _, _, _) = ensure_pooled_connection(settings, false).await?;
    Ok(handle)
}

/// Acquires (or creates) a pinned SSH connection for a long-lived session (e.g. Remote LS).
/// While pinned, the idle reaper will not close the connection.
pub(crate) async fn acquire_pinned_handle(settings: &SshSettings) -> Result<PinnedSshHandle> {
    let (key, handle, _, _, pinned_count) = ensure_pooled_connection(settings, true).await?;
    Ok(PinnedSshHandle {
        handle,
        pool_key: key,
        pinned_count,
        released: AtomicBool::new(false),
    })
}

/// Attempts to open a session channel on an already-live pooled SSH connection without
/// triggering a new TCP connection or authentication prompt.
pub(crate) async fn try_open_shared_session(
    settings: &SshSettings,
) -> Option<(Arc<client::Handle<VerifyHost>>, russh::Channel<client::Msg>)> {
    let key = pool_key(settings);
    let slot = SHELL_POOL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .cloned()?;
    let handle = {
        let mut guard = slot.lock().await;
        if guard.as_ref().is_some_and(|conn| conn.handle.is_closed()) {
            *guard = None;
            return None;
        }
        let conn = guard.as_ref()?;
        *conn.last_used.lock().unwrap_or_else(|e| e.into_inner()) = std::time::Instant::now();
        conn.handle.clone()
    };
    let channel = handle.channel_open_session().await.ok()?;
    Some((handle, channel))
}

/// Opens a session channel for a short command, reusing one SSH connection per
/// host instead of paying a full handshake and authentication for every command.
pub(crate) async fn open_pooled_session(settings: &SshSettings) -> Result<PooledChannel> {
    let key = pool_key(settings);
    let slot = get_or_create_slot(&key);
    for attempt in 0..2 {
        let (_, handle, slots, last_used, _) = ensure_pooled_connection(settings, false).await?;
        let permit = slots.acquire_owned().await?;
        *last_used.lock().unwrap_or_else(|e| e.into_inner()) = std::time::Instant::now();
        match handle.channel_open_session().await {
            Ok(channel) => {
                return Ok(PooledChannel {
                    channel,
                    _slot: Some(permit),
                    _dedicated: None,
                });
            }
            Err(_) if handle.is_closed() && attempt == 0 => {
                let mut guard = slot.lock().await;
                if guard
                    .as_ref()
                    .is_some_and(|conn| Arc::ptr_eq(&conn.handle, &handle))
                {
                    *guard = None;
                }
            }
            // The server refused another session on a live connection (for
            // example a low MaxSessions): fall back to a dedicated connection.
            Err(_) => break,
        }
    }
    let dedicated = Box::pin(connect(settings.clone())).await?;
    let channel = dedicated.channel_open_session().await?;
    Ok(PooledChannel {
        channel,
        _slot: None,
        _dedicated: Some(dedicated),
    })
}

fn spawn_pool_reaper(key: String, slot: PoolSlot, conn: &PooledConnection) {
    let handle = Arc::downgrade(&conn.handle);
    let slots = conn.slots.clone();
    let last_used = conn.last_used.clone();
    let pinned_count = conn.pinned_count.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let Some(handle) = handle.upgrade() else {
                return;
            };
            let idle = last_used
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .elapsed();
            let busy = slots.available_permits() < POOL_MAX_SESSIONS
                || pinned_count.load(Ordering::Acquire) > 0;
            if !handle.is_closed() && (busy || idle < POOL_IDLE) {
                continue;
            }
            let mut guard = slot.lock().await;
            let still_active = !handle.is_closed()
                && (slots.available_permits() < POOL_MAX_SESSIONS
                    || pinned_count.load(Ordering::Acquire) > 0
                    || last_used
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .elapsed()
                        < POOL_IDLE);
            if still_active {
                continue;
            }
            if guard
                .as_ref()
                .is_some_and(|conn| Arc::ptr_eq(&conn.handle, &handle))
            {
                *guard = None;
                drop(guard);
                let mut pool = SHELL_POOL.lock().unwrap_or_else(|e| e.into_inner());
                if pool.get(&key).is_some_and(|s| Arc::strong_count(s) <= 2) {
                    pool.remove(&key);
                }
            }
            let _ = handle
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
            return;
        }
    });
}

pub(crate) async fn exec_output_pooled(
    settings: &SshSettings,
    command: &str,
    limit: Duration,
) -> Result<(u32, String, String)> {
    let mut pooled = open_pooled_session(settings).await?;
    timeout(limit, exec_on_channel(&mut pooled.channel, command))
        .await
        .context("Timed out running SSH command")?
}

pub(crate) async fn exec_output(
    ssh: &client::Handle<VerifyHost>,
    command: &str,
) -> Result<(u32, String, String)> {
    let mut channel = ssh.channel_open_session().await?;
    exec_on_channel(&mut channel, command).await
}

async fn exec_on_channel(
    channel: &mut russh::Channel<client::Msg>,
    command: &str,
) -> Result<(u32, String, String)> {
    channel.exec(true, command).await?;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = None;
    while let Some(event) = channel.wait().await {
        match event {
            ChannelMsg::Data { data } if stdout.len() < 4 * 1024 * 1024 => {
                stdout.extend_from_slice(&data);
            }
            ChannelMsg::ExtendedData { data, .. } if stderr.len() < 1024 * 1024 => {
                stderr.extend_from_slice(&data);
            }
            ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
            ChannelMsg::Close | ChannelMsg::Failure => break,
            _ => {}
        }
    }
    Ok((
        exit_code.unwrap_or(1),
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&stderr).into_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (PathBuf, SshStore) {
        let dir = std::env::temp_dir().join(format!("agd-ssh-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        (dir.clone(), SshStore::new(dir))
    }

    #[test]
    fn parses_wsl_utf16le_with_and_without_bom_and_utf8() {
        // UTF-16LE with BOM + CRLF + trailing NUL + blank lines + duplicate
        let text = "Ubuntu-24.04\r\n\r\nDebian\0\r\nUbuntu-24.04\r\n";
        let mut utf16_bom = vec![0xFF, 0xFE];
        for unit in text.encode_utf16() {
            utf16_bom.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            parse_wsl_list_output(&utf16_bom),
            ["Ubuntu-24.04", "Debian"]
        );

        // UTF-16LE without BOM
        let utf16_no_bom = &utf16_bom[2..];
        assert_eq!(
            parse_wsl_list_output(utf16_no_bom),
            ["Ubuntu-24.04", "Debian"]
        );

        // UTF-8 fallback
        assert_eq!(
            parse_wsl_list_output(b"\xEF\xBB\xBFArch\r\n\nUbuntu\n"),
            ["Arch", "Ubuntu"]
        );
        assert!(parse_wsl_list_output(b"").is_empty());
    }

    #[test]
    fn rsa_pins_limit_negotiation_to_rsa_including_sha2() {
        let default = russh::Preferred::default();
        let preferred = preferred_host_keys(Some(keys::Algorithm::Rsa { hash: None }));
        assert_eq!(
            preferred.key,
            default
                .key
                .iter()
                .filter(|algorithm| matches!(algorithm, keys::Algorithm::Rsa { .. }))
                .cloned()
                .collect::<Vec<_>>()
        );
        assert!(
            preferred
                .key
                .iter()
                .any(|algorithm| matches!(algorithm, keys::Algorithm::Rsa { hash: Some(_) }))
        );
        assert_eq!(preferred_host_keys(None).key, default.key);
    }

    #[tokio::test]
    async fn settings_default_and_persist() {
        let (dir, store) = temp_store();
        let defaults = store.get_settings().await.unwrap();
        assert_eq!(defaults, AppSettings::default());
        assert!(defaults.auto_connect);
        assert_eq!(defaults.default_target, "local");
        assert_eq!(defaults.data_dir_mode, DataDirMode::Shared);
        assert_eq!(defaults.external_editor, "auto");
        assert!(defaults.notifications_enabled);
        assert!(!defaults.minimize_to_tray);
        assert!(!defaults.cache_keepalive_enabled);
        assert_eq!(defaults.auto_compact_tokens, 0);
        assert_eq!(defaults.low_quota_alert_percent, 15);
        assert_eq!(defaults.stall_hint_minutes, 5);
        assert_eq!(defaults.theme_preset, "default");

        let updated = store
            .save_settings(AppSettings {
                auto_connect: false,
                default_target: "prod-box".into(),
                data_dir_mode: DataDirMode::Isolated,
                host_data_dir_modes: BTreeMap::from([(
                    "wsl:Ubuntu-24.04".into(),
                    DataDirMode::Shared,
                )]),
                ..AppSettings::default()
            })
            .await
            .unwrap();
        assert!(!updated.auto_connect);
        assert_eq!(updated.default_target, "prod-box");
        assert_eq!(updated.data_dir_mode, DataDirMode::Isolated);
        assert_eq!(
            updated.effective_data_dir_mode("wsl:Ubuntu-24.04"),
            DataDirMode::Shared
        );
        assert_eq!(store.get_settings().await.unwrap(), updated);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn ssh_host_crud_preserves_secrets_and_hides_them_in_host() {
        let (dir, store) = temp_store();

        // Local is always first
        let initial = store.list_targets().await.unwrap();
        assert_eq!(initial[0].alias, "local");
        assert_eq!(initial[0].kind, TargetKind::Local);

        // Reject reserved aliases
        assert!(
            store
                .save_ssh_host(SshHostInput {
                    previous_alias: None,
                    alias: "local".into(),
                    hostname: "10.0.0.1".into(),
                    port: 22,
                    user: "root".into(),
                    auth_method: AuthMethod::AppKey,
                    password: None,
                    clear_password: false,
                    private_key_path: None,
                    passphrase: None,
                })
                .await
                .is_err()
        );
        assert!(
            store
                .save_ssh_host(SshHostInput {
                    previous_alias: None,
                    alias: "wsl:Ubuntu".into(),
                    hostname: "10.0.0.1".into(),
                    port: 22,
                    user: "root".into(),
                    auth_method: AuthMethod::AppKey,
                    password: None,
                    clear_password: false,
                    private_key_path: None,
                    passphrase: None,
                })
                .await
                .is_err()
        );

        // Create password host
        let host = store
            .save_ssh_host(SshHostInput {
                previous_alias: None,
                alias: "dev".into(),
                hostname: "192.168.1.10".into(),
                port: 2222,
                user: "alice".into(),
                auth_method: AuthMethod::Password,
                password: Some("s3cr3t!".into()),
                clear_password: false,
                private_key_path: None,
                passphrase: None,
            })
            .await
            .unwrap();
        assert!(host.has_password);
        assert!(!host.has_passphrase);
        let serialized = serde_json::to_string(&host).unwrap();
        assert!(!serialized.contains("s3cr3t!"));

        // Edit host renaming alias with empty password -> preserves secret
        let edited = store
            .save_ssh_host(SshHostInput {
                previous_alias: Some("dev".into()),
                alias: "dev-renamed".into(),
                hostname: "192.168.1.11".into(),
                port: 2222,
                user: "alice".into(),
                auth_method: AuthMethod::Password,
                password: Some(String::new()),
                clear_password: false,
                private_key_path: None,
                passphrase: None,
            })
            .await
            .unwrap();
        assert_eq!(edited.alias, "dev-renamed");
        assert!(edited.has_password);
        let resolved = store.resolve_settings("dev-renamed").await.unwrap();
        match resolved.auth {
            ResolvedAuth::Password { password } => assert_eq!(password.as_deref(), Some("s3cr3t!")),
            other => panic!("expected password auth, got {other:?}"),
        }

        // Edit host with clear_password=true -> removes saved password for pure interactive auth
        let cleared = store
            .save_ssh_host(SshHostInput {
                previous_alias: Some("dev-renamed".into()),
                alias: "dev-renamed".into(),
                hostname: "192.168.1.11".into(),
                port: 2222,
                user: "alice".into(),
                auth_method: AuthMethod::Password,
                password: None,
                clear_password: true,
                private_key_path: None,
                passphrase: None,
            })
            .await
            .unwrap();
        assert!(!cleared.has_password);
        let resolved_cleared = store.resolve_settings("dev-renamed").await.unwrap();
        match resolved_cleared.auth {
            ResolvedAuth::Password { password } => assert_eq!(password, None),
            other => panic!("expected password auth, got {other:?}"),
        }

        // Create password host with no saved password (interactive-only password + OTP)
        let interactive = store
            .save_ssh_host(SshHostInput {
                previous_alias: None,
                alias: "otp-host".into(),
                hostname: "10.0.0.9".into(),
                port: 22,
                user: "carol".into(),
                auth_method: AuthMethod::Password,
                password: None,
                clear_password: false,
                private_key_path: None,
                passphrase: None,
            })
            .await
            .unwrap();
        assert!(!interactive.has_password);
        match store.resolve_settings("otp-host").await.unwrap().auth {
            ResolvedAuth::Password { password } => assert_eq!(password, None),
            other => panic!("expected password auth, got {other:?}"),
        }
        store.delete_ssh_host("otp-host").await.unwrap();

        // Private key with passphrase preservation
        let pk = store
            .save_ssh_host(SshHostInput {
                previous_alias: None,
                alias: "keyhost".into(),
                hostname: "10.0.0.2".into(),
                port: 22,
                user: "bob".into(),
                auth_method: AuthMethod::PrivateKey,
                password: None,
                clear_password: false,
                private_key_path: Some("/tmp/my_key".into()),
                passphrase: Some("pass-123".into()),
            })
            .await
            .unwrap();
        assert!(pk.has_passphrase);
        assert!(!serde_json::to_string(&pk).unwrap().contains("pass-123"));

        store
            .save_ssh_host(SshHostInput {
                previous_alias: Some("keyhost".into()),
                alias: "keyhost".into(),
                hostname: "10.0.0.3".into(),
                port: 22,
                user: "bob".into(),
                auth_method: AuthMethod::PrivateKey,
                password: None,
                clear_password: false,
                private_key_path: Some("/tmp/my_key".into()),
                passphrase: None,
            })
            .await
            .unwrap();
        let resolved_pk = store.resolve_settings("keyhost").await.unwrap();
        match resolved_pk.auth {
            ResolvedAuth::PrivateKey { passphrase, .. } => {
                assert_eq!(passphrase.as_deref(), Some("pass-123"));
            }
            other => panic!("expected private key auth, got {other:?}"),
        }

        // Cannot delete local, can delete SSH host
        assert!(store.delete_ssh_host("local").await.is_err());
        store.delete_ssh_host("dev-renamed").await.unwrap();
        store.delete_ssh_host("keyhost").await.unwrap();
        let remaining = store.list_targets().await.unwrap();
        assert!(!remaining.iter().any(|h| h.kind == TargetKind::Ssh));

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn app_ed25519_keygen_and_regeneration_and_permissions() {
        let (dir, store) = temp_store();
        let pub1 = store.app_public_key().await.unwrap();
        assert!(pub1.starts_with("ssh-ed25519 "));
        assert!(keys::PublicKey::from_openssh(&pub1).is_ok());
        // Calling again returns the same key
        assert_eq!(store.app_public_key().await.unwrap(), pub1);

        // Private key is loadable by russh
        let loaded = keys::load_secret_key(store.app_private_key_path(), None).unwrap();
        assert_eq!(loaded.public_key().to_openssh().unwrap(), pub1);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let priv_mode = std::fs::metadata(store.app_private_key_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let pub_mode = std::fs::metadata(store.app_public_key_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(priv_mode, 0o600);
            assert_eq!(pub_mode, 0o644);
        }

        let pub2 = store.regenerate_app_key().await.unwrap();
        assert!(pub2.starts_with("ssh-ed25519 "));
        assert_ne!(pub1, pub2);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn known_hosts_unknown_trusted_changed_and_prefix_preservation() {
        let (dir, store) = temp_store();
        let (_, pub1_line) = generate_ed25519_keypair().unwrap();
        let (_, pub2_line) = generate_ed25519_keypair().unwrap();
        let key1 = keys::PublicKey::from_openssh(pub1_line.trim()).unwrap();
        let key2 = keys::PublicKey::from_openssh(pub2_line.trim()).unwrap();

        // 1. Unknown host key
        let verifier = VerifyHost::new("example.com".into(), 2222, None);
        let err = verifier.verify_key(&key1).unwrap_err();
        let wrapped = wrap_preserving_host_key(err, "Connecting to dev");
        let msg = format!("{wrapped:#}");
        assert!(msg.starts_with(HOST_KEY_UNKNOWN_PREFIX), "got: {msg}");
        let prompt: HostKeyPrompt =
            serde_json::from_str(msg.strip_prefix(HOST_KEY_UNKNOWN_PREFIX).unwrap()).unwrap();
        assert_eq!(prompt.hostname, "example.com");
        assert_eq!(prompt.port, 2222);
        assert_eq!(prompt.algorithm, "ssh-ed25519");
        assert!(prompt.fingerprint.starts_with("SHA256:"));
        assert_eq!(prompt.previous_fingerprint, None);

        // 2. Trust host key and verify match
        let saved = store
            .trust_host_key(&prompt.hostname, prompt.port, &prompt.public_key)
            .await
            .unwrap();
        assert_eq!(saved.endpoint, "example.com:2222");
        assert_eq!(store.list_known_hosts().await.unwrap().len(), 1);

        let verifier_trusted = VerifyHost::new("example.com".into(), 2222, Some(saved.clone()));
        assert!(verifier_trusted.verify_key(&key1).unwrap());

        // 3. Different key triggers HOST_KEY_CHANGED with previousFingerprint
        let err_changed = verifier_trusted.verify_key(&key2).unwrap_err();
        let msg_changed = format!("{err_changed:#}");
        assert!(
            msg_changed.starts_with(HOST_KEY_CHANGED_PREFIX),
            "got: {msg_changed}"
        );
        let changed_prompt: HostKeyPrompt =
            serde_json::from_str(msg_changed.strip_prefix(HOST_KEY_CHANGED_PREFIX).unwrap())
                .unwrap();
        assert_eq!(
            changed_prompt.previous_fingerprint.as_deref(),
            Some(saved.fingerprint.as_str())
        );
        assert_ne!(changed_prompt.fingerprint, saved.fingerprint);

        // 4. Remove known host
        store.remove_known_host("example.com:2222").await.unwrap();
        assert!(store.list_known_hosts().await.unwrap().is_empty());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn app_settings_supports_per_host_data_dir_modes_and_legacy_json() {
        let legacy: AppSettings =
            serde_json::from_str(r#"{"autoConnect":true,"defaultTarget":"local"}"#).unwrap();
        assert_eq!(legacy.data_dir_mode, DataDirMode::Shared);
        assert!(legacy.host_data_dir_modes.is_empty());
        assert_eq!(legacy.effective_data_dir_mode("local"), DataDirMode::Shared);
        assert_eq!(
            legacy.effective_data_dir_mode("wsl:Ubuntu-24.04"),
            DataDirMode::Shared
        );

        let mut custom = legacy;
        custom
            .host_data_dir_modes
            .insert("wsl:Ubuntu-24.04".into(), DataDirMode::Isolated);
        custom
            .host_data_dir_modes
            .insert("dev-ssh".into(), DataDirMode::SharedInsiders);
        assert_eq!(custom.effective_data_dir_mode("local"), DataDirMode::Shared);
        assert_eq!(
            custom.effective_data_dir_mode("wsl:Ubuntu-24.04"),
            DataDirMode::Isolated
        );
        assert_eq!(
            custom.effective_data_dir_mode("dev-ssh"),
            DataDirMode::SharedInsiders
        );
        assert_eq!(custom.effective_app_data_dir("local"), OFFICIAL_DATA_DIR);
        assert_eq!(
            custom.effective_app_data_dir("wsl:Ubuntu-24.04"),
            ISOLATED_DATA_DIR
        );
        assert_eq!(
            custom.effective_app_data_dir("dev-ssh"),
            OFFICIAL_INSIDERS_DATA_DIR
        );

        custom.data_dir_mode = DataDirMode::SharedInsiders;
        assert_eq!(
            custom.effective_app_data_dir("local"),
            OFFICIAL_INSIDERS_DATA_DIR
        );
        assert_eq!(
            custom.effective_app_data_dir("wsl:Ubuntu-24.04"),
            ISOLATED_DATA_DIR
        );
    }

    #[test]
    fn app_settings_serde_roundtrip_and_backwards_compatibility() {
        // Empty JSON object falls back cleanly to defaults
        let from_empty: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(from_empty, AppSettings::default());

        // Legacy settings.json without any new keys stays 100% compatible
        let legacy: AppSettings = serde_json::from_str(
            r#"{"autoConnect":false,"defaultTarget":"dev-box","dataDirMode":"isolated","unknownFutureField":123}"#,
        )
        .unwrap();
        assert!(!legacy.auto_connect);
        assert_eq!(legacy.default_target, "dev-box");
        assert_eq!(legacy.data_dir_mode, DataDirMode::Isolated);
        assert!(legacy.hidden_projects.is_empty());
        assert!(legacy.pinned_projects.is_empty());
        assert!(legacy.project_aliases.is_empty());
        assert!(legacy.collapsed_projects.is_empty());
        assert_eq!(legacy.external_editor, "auto");
        assert!(legacy.notifications_enabled);
        assert_eq!(legacy.notification_events, NotificationEvents::default());
        assert_eq!(legacy.notification_when, "unfocused");
        assert_eq!(legacy.notification_sound, "chime");
        assert!(legacy.notification_dock_badge);
        assert!(!legacy.minimize_to_tray);
        assert!(!legacy.cache_keepalive_enabled);
        assert_eq!(legacy.auto_compact_tokens, 0);
        assert_eq!(legacy.low_quota_alert_percent, 15);
        assert_eq!(legacy.stall_hint_minutes, 5);
        assert_eq!(legacy.theme_preset, "default");
        assert!(legacy.show_reply_suggestions);
        assert_eq!(legacy.reply_suggestion_source, "auto");
        assert_eq!(legacy.code_font_family, "");
        assert_eq!(legacy.code_font_size, 13.0);
        assert_eq!(legacy.code_line_height, 1.5);
        assert!(!legacy.code_font_ligatures);
        assert_eq!(legacy.terminal_font_family, "");
        assert_eq!(legacy.terminal_font_size, 12.5);
        assert_eq!(legacy.terminal_line_height, 1.38);
        assert_eq!(legacy.terminal_cursor_style, "block");
        assert!(legacy.terminal_cursor_blink);
        assert_eq!(legacy.terminal_scrollback, 5000);

        // Full settings round-trip with camelCase JSON keys
        let mut full = AppSettings {
            auto_connect: false,
            default_target: "wsl:Ubuntu-24.04".into(),
            data_dir_mode: DataDirMode::Isolated,
            host_data_dir_modes: BTreeMap::from([
                ("local".into(), DataDirMode::Shared),
                ("dev-ssh".into(), DataDirMode::SharedInsiders),
            ]),
            host_ls_proxies: BTreeMap::from([(
                "local".into(),
                LsProxyConfig {
                    mode: LsProxyMode::Custom,
                    url: "http://127.0.0.1:7890".into(),
                    no_proxy: "internal.corp".into(),
                },
            )]),
            hidden_projects: BTreeMap::from([(
                "local".into(),
                vec![r"C:\Users\Alice\Secret".into()],
            )]),
            pinned_projects: BTreeMap::from([(
                "wsl:Ubuntu-24.04".into(),
                vec!["/home/alice/core".into()],
            )]),
            project_aliases: BTreeMap::from([(
                "wsl:Ubuntu-24.04".into(),
                BTreeMap::from([("/home/alice/core".into(), "Core Repo".into())]),
            )]),
            collapsed_projects: BTreeMap::from([(
                "local".into(),
                vec![r"C:\Users\Alice\Archive".into()],
            )]),
            external_editor: "cursor".into(),
            notifications_enabled: false,
            notification_events: NotificationEvents {
                approval: true,
                finished: false,
            },
            notification_when: "always".into(),
            notification_sound: "system:Glass".into(),
            notification_dock_badge: false,
            minimize_to_tray: true,
            cache_keepalive_enabled: true,
            auto_compact_tokens: 120_000,
            low_quota_alert_percent: 25,
            stall_hint_minutes: 8,
            theme_preset: "nord-custom".into(),
            send_shortcut: "ctrl_enter".into(),
            default_model: "gemini-4-neon".into(),
            default_effort: "high".into(),
            response_language: "Simplified Chinese (简体中文)".into(),
            show_reply_suggestions: false,
            reply_suggestion_source: "native".into(),
            approval_policy: "auto_safe".into(),
            paste_collapse_threshold: 1200,
            persist_composer_drafts: true,
            custom_keybindings: BTreeMap::from([("openBtw".into(), "Ctrl+Shift+B".into())]),
            keybindings_version: 2,
            code_font_family: "Fira Code, JetBrains Mono".into(),
            code_font_size: 14.5,
            code_line_height: 1.65,
            code_font_ligatures: true,
            terminal_font_family: "MesloLGS NF".into(),
            terminal_font_size: 13.0,
            terminal_line_height: 1.25,
            terminal_cursor_style: "bar".into(),
            terminal_cursor_blink: false,
            terminal_scrollback: 12_000,
            update_channel: "dev".into(),
            browser_engine_mode: "chrome".into(),
            browser_custom_executable_path: String::new(),
            browser_mirror_mode: "auto".into(),
            browser_custom_mirror_base: String::new(),
            browser_download_proxy: String::new(),
        };
        let value = serde_json::to_value(&full).unwrap();
        assert_eq!(value["hostDataDirModes"]["dev-ssh"], "sharedInsiders");
        assert_eq!(value["updateChannel"], "dev");
        assert_eq!(value["sendShortcut"], "ctrl_enter");
        assert_eq!(value["defaultEffort"], "high");
        assert_eq!(value["showReplySuggestions"], false);
        assert_eq!(value["replySuggestionSource"], "native");
        assert_eq!(value["approvalPolicy"], "auto_safe");
        assert_eq!(value["pasteCollapseThreshold"], 1200);
        assert_eq!(value["customKeybindings"]["openBtw"], "Ctrl+Shift+B");
        assert_eq!(value["keybindingsVersion"], 2);
        assert_eq!(value["codeFontFamily"], "Fira Code, JetBrains Mono");
        assert_eq!(value["codeFontSize"], 14.5);
        assert_eq!(value["codeLineHeight"], 1.65);
        assert_eq!(value["codeFontLigatures"], true);
        assert_eq!(value["terminalFontFamily"], "MesloLGS NF");
        assert_eq!(value["terminalFontSize"], 13.0);
        assert_eq!(value["terminalLineHeight"], 1.25);
        assert_eq!(value["terminalCursorStyle"], "bar");
        assert_eq!(value["terminalCursorBlink"], false);
        assert_eq!(value["terminalScrollback"], 12_000);
        assert_eq!(value["externalEditor"], "cursor");
        assert_eq!(value["notificationsEnabled"], false);
        assert_eq!(value["notificationEvents"]["approval"], true);
        assert_eq!(value["notificationEvents"]["finished"], false);
        assert_eq!(value["notificationWhen"], "always");
        assert_eq!(value["notificationSound"], "system:Glass");
        assert_eq!(value["notificationDockBadge"], false);
        assert_eq!(value["minimizeToTray"], true);
        assert_eq!(value["cacheKeepaliveEnabled"], true);
        assert_eq!(value["autoCompactTokens"], 120_000);
        assert_eq!(value["lowQuotaAlertPercent"], 25);
        assert_eq!(value["stallHintMinutes"], 8);
        assert_eq!(value["themePreset"], "nord-custom");
        assert_eq!(
            value["hiddenProjects"]["local"][0],
            r"C:\Users\Alice\Secret"
        );
        assert_eq!(
            value["pinnedProjects"]["wsl:Ubuntu-24.04"][0],
            "/home/alice/core"
        );
        assert_eq!(
            value["projectAliases"]["wsl:Ubuntu-24.04"]["/home/alice/core"],
            "Core Repo"
        );
        assert_eq!(
            value["collapsedProjects"]["local"][0],
            r"C:\Users\Alice\Archive"
        );

        let decoded: AppSettings = serde_json::from_value(value).unwrap();
        full.sanitize();
        assert_eq!(decoded, full);
    }

    #[test]
    fn app_settings_sanitizes_code_font_and_terminal_bounds() {
        let mut s = AppSettings {
            code_font_family: "  JetBrains Mono; } body { \n".into(),
            code_font_size: 42.0,
            code_line_height: f64::NAN,
            code_font_ligatures: true,
            terminal_font_family: "MesloLGS NF\t<script>".into(),
            terminal_font_size: 3.0,
            terminal_line_height: 9.5,
            terminal_cursor_style: "  UNDERLINE ".into(),
            terminal_cursor_blink: false,
            terminal_scrollback: 100,
            ..AppSettings::default()
        };
        s.sanitize();
        assert_eq!(s.code_font_family, "JetBrains Mono body");
        assert_eq!(s.code_font_size, 24.0);
        assert_eq!(s.code_line_height, 1.5);
        assert!(s.code_font_ligatures);
        assert_eq!(s.terminal_font_family, "MesloLGS NF script");
        assert_eq!(s.terminal_font_size, 10.0);
        assert_eq!(s.terminal_line_height, 2.2);
        assert_eq!(s.terminal_cursor_style, "underline");
        assert!(!s.terminal_cursor_blink);
        assert_eq!(s.terminal_scrollback, 500);

        s.terminal_cursor_style = "invalid".into();
        s.terminal_scrollback = 999_999;
        s.code_font_size = f64::INFINITY;
        s.reply_suggestion_source = "  Builtin ".into();
        s.sanitize();
        assert_eq!(s.terminal_cursor_style, "block");
        assert_eq!(s.terminal_scrollback, 50_000);
        assert_eq!(s.code_font_size, 13.0);
        assert_eq!(s.reply_suggestion_source, "builtin");

        s.reply_suggestion_source = "unknown-mode".into();
        s.update_channel = "  DEV ".into();
        s.sanitize();
        assert_eq!(s.reply_suggestion_source, "auto");
        assert_eq!(s.update_channel, "dev");

        s.update_channel = "nightly".into();
        s.sanitize();
        assert_eq!(s.update_channel, "stable");
    }

    #[test]
    fn app_settings_hide_and_unhide_project_normalizes_slashes_and_windows_case() {
        let mut settings = AppSettings::default();

        // POSIX paths: strip trailing slashes, preserve case, preserve root "/"
        settings.hide_project("wsl:Ubuntu-24.04", "/home/alice/Repo///");
        assert!(settings.is_project_hidden("wsl:Ubuntu-24.04", "/home/alice/Repo"));
        assert!(settings.is_project_hidden("wsl:Ubuntu-24.04", "/home/alice/Repo/"));
        assert!(!settings.is_project_hidden("wsl:Ubuntu-24.04", "/home/alice/repo"));
        assert!(!settings.is_project_hidden("local", "/home/alice/Repo"));

        // Duplicate hide with trailing slash does not create duplicates
        settings.hide_project("wsl:Ubuntu-24.04", "/home/alice/Repo");
        assert_eq!(settings.hidden_projects["wsl:Ubuntu-24.04"].len(), 1);
        assert_eq!(
            settings.hidden_projects["wsl:Ubuntu-24.04"][0],
            "/home/alice/Repo"
        );

        // Root POSIX path stays "/"
        settings.hide_project("wsl:Ubuntu-24.04", "///");
        assert!(settings.is_project_hidden("wsl:Ubuntu-24.04", "/"));
        settings.unhide_project("wsl:Ubuntu-24.04", "/");
        assert!(!settings.is_project_hidden("wsl:Ubuntu-24.04", "/"));

        // Windows drive paths: case-insensitive and slash-agnostic, including \\?\ prefix
        settings.hide_project("local", r"C:\Users\Alice\MyApp\");
        assert!(settings.is_project_hidden("local", "c:/users/alice/myapp"));
        assert!(settings.is_project_hidden("local", r"C:\USERS\ALICE\MYAPP\\"));
        assert!(settings.is_project_hidden("local", r"\\?\C:\Users\Alice\MyApp\"));
        settings.hide_project("local", "c:/users/alice/myapp/");
        assert_eq!(settings.hidden_projects["local"].len(), 1);

        // Windows drive root
        settings.hide_project("local", r"D:\\\");
        assert!(settings.is_project_hidden("local", "d:/"));
        assert!(settings.is_project_hidden("local", "D:"));
        settings.unhide_project("local", "d:/");
        assert!(!settings.is_project_hidden("local", r"D:\"));

        // Windows WSL UNC paths
        settings.hide_project("local", r"\\wsl.localhost\Ubuntu-24.04\home\dev\app\");
        assert!(
            settings.is_project_hidden("local", "//WSL.LOCALHOST/ubuntu-24.04/home/dev/app///")
        );
        assert!(
            settings.is_project_hidden("local", r"\\?\UNC\wsl.localhost\Ubuntu-24.04\home\dev\app")
        );

        // Unhide removes matched entries and cleans up empty host maps
        settings.unhide_project("local", "c:/users/alice/myapp/");
        assert!(!settings.is_project_hidden("local", r"C:\Users\Alice\MyApp"));
        settings.unhide_project("local", "//wsl.localhost/ubuntu-24.04/home/dev/app");
        assert!(!settings.hidden_projects.contains_key("local"));

        // Empty host or path are safe no-ops
        settings.hide_project("", "/tmp/a");
        settings.hide_project("local", "   ");
        assert!(!settings.is_project_hidden("", "/tmp/a"));
        assert!(!settings.is_project_hidden("local", "   "));
    }

    #[tokio::test]
    async fn settings_store_sanitizes_extended_preferences_on_save() {
        let (dir, store) = temp_store();
        let saved = store
            .save_settings(AppSettings {
                default_target: "  ".into(),
                hidden_projects: BTreeMap::from([
                    (
                        "local".into(),
                        vec![r"C:\Work\App\".into(), "c:/work/app".into(), "  ".into()],
                    ),
                    ("  ".into(), vec!["/ignored".into()]),
                ]),
                project_aliases: BTreeMap::from([(
                    "local".into(),
                    BTreeMap::from([
                        ("/home/dev/a/".into(), " Alpha ".into()),
                        ("/home/dev/empty".into(), "   ".into()),
                    ]),
                )]),
                external_editor: "VSCode".into(),
                low_quota_alert_percent: 180,
                theme_preset: "   ".into(),
                ..AppSettings::default()
            })
            .await
            .unwrap();

        assert_eq!(saved.default_target, "local");
        assert_eq!(saved.external_editor, "vscode");
        assert_eq!(saved.low_quota_alert_percent, 100);
        assert_eq!(saved.theme_preset, "default");
        assert_eq!(saved.hidden_projects.len(), 1);
        assert_eq!(saved.hidden_projects["local"], vec![r"C:\Work\App"]);
        assert_eq!(
            saved.project_aliases["local"],
            BTreeMap::from([("/home/dev/a".into(), "Alpha".into())])
        );

        let fallback_editor = store
            .save_settings(AppSettings {
                external_editor: "not-a-supported-editor".into(),
                ..saved
            })
            .await
            .unwrap();
        assert_eq!(fallback_editor.external_editor, "auto");
        assert_eq!(store.get_settings().await.unwrap(), fallback_editor);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn default_and_legacy_config_dir_use_expected_identifiers() {
        let current = SshStore::default_app_config_dir().unwrap();
        let legacy = SshStore::legacy_app_config_dir().unwrap();
        assert_eq!(
            current.file_name().and_then(|n| n.to_str()),
            Some(APP_IDENTIFIER)
        );
        assert_eq!(
            legacy.file_name().and_then(|n| n.to_str()),
            Some(LEGACY_APP_IDENTIFIER)
        );
        assert_eq!(current.parent(), legacy.parent());
    }

    #[test]
    fn legacy_config_migration_is_noop_on_fresh_install() {
        let root = std::env::temp_dir().join(format!("anticode-mig-fresh-{}", Uuid::new_v4()));
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(APP_IDENTIFIER);

        let report = migrate_legacy_config_dir_between(&legacy, &target);
        assert!(!report.legacy_found);
        assert!(!report.migrated);
        assert!(!report.already_migrated);
        assert_eq!(report.copied_files, 0);
        assert!(report.errors.is_empty());
        assert!(!target.exists());
    }

    #[test]
    fn legacy_config_migration_copies_missing_preserves_existing_and_unix_perms_once() {
        let root = std::env::temp_dir().join(format!("anticode-mig-test-{}", Uuid::new_v4()));
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(APP_IDENTIFIER);
        std::fs::create_dir_all(legacy.join("ssh")).unwrap();
        std::fs::create_dir_all(legacy.join("plugins/demo")).unwrap();
        std::fs::create_dir_all(&target).unwrap();

        std::fs::write(legacy.join("settings.json"), r#"{"theme":"legacy"}"#).unwrap();
        std::fs::write(legacy.join("projects.json"), r#"{"local":["/app"]}"#).unwrap();
        std::fs::write(legacy.join("ssh/id_ed25519"), "LEGACY-PRIVATE-KEY\n").unwrap();
        std::fs::write(legacy.join("ssh/id_ed25519.pub"), "ssh-ed25519 AAAA\n").unwrap();
        std::fs::write(legacy.join("ssh/known_hosts.json"), "{}").unwrap();
        std::fs::write(legacy.join("plugins/demo/manifest.json"), r#"{"id":"demo"}"#).unwrap();

        // Pre-existing files in target (e.g. fresh settings + app.log from logging::init) must NOT be overwritten
        std::fs::write(target.join("settings.json"), r#"{"theme":"new-target"}"#).unwrap();
        std::fs::write(target.join("app.log"), "new log line\n").unwrap();
        std::fs::write(legacy.join("app.log"), "old log line\n").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            std::fs::set_permissions(legacy.join("ssh"), std::fs::Permissions::from_mode(0o700))
                .unwrap();
            std::fs::set_permissions(
                legacy.join("ssh/id_ed25519"),
                std::fs::Permissions::from_mode(0o600),
            )
            .unwrap();
            std::fs::set_permissions(
                legacy.join("ssh/known_hosts.json"),
                std::fs::Permissions::from_mode(0o600),
            )
            .unwrap();
            std::fs::set_permissions(
                legacy.join("ssh/id_ed25519.pub"),
                std::fs::Permissions::from_mode(0o644),
            )
            .unwrap();
            let outside = root.join("outside-secret.txt");
            std::fs::write(&outside, "secret").unwrap();
            symlink(&outside, legacy.join("escape-link")).unwrap();
        }

        // First migration via public sibling resolver
        let report = SshStore::migrate_legacy_config_dir(&target);
        assert!(report.legacy_found);
        assert!(report.migrated);
        assert!(!report.already_migrated);
        assert!(report.errors.is_empty(), "unexpected errors: {:?}", report.errors);
        assert_eq!(report.copied_files, 5);
        assert_eq!(report.skipped_existing, 2);

        // Existing target files were never overwritten
        assert_eq!(
            std::fs::read_to_string(target.join("settings.json")).unwrap(),
            r#"{"theme":"new-target"}"#
        );
        assert_eq!(
            std::fs::read_to_string(target.join("app.log")).unwrap(),
            "new log line\n"
        );

        // Missing files & nested subdirs were migrated intact
        assert_eq!(
            std::fs::read_to_string(target.join("projects.json")).unwrap(),
            r#"{"local":["/app"]}"#
        );
        assert_eq!(
            std::fs::read_to_string(target.join("ssh/id_ed25519")).unwrap(),
            "LEGACY-PRIVATE-KEY\n"
        );
        assert_eq!(
            std::fs::read_to_string(target.join("plugins/demo/manifest.json")).unwrap(),
            r#"{"id":"demo"}"#
        );

        // Legacy directory remains untouched (never deleted)
        assert!(legacy.join("projects.json").exists());
        assert!(legacy.join("ssh/id_ed25519").exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(report.skipped_symlinks, 1);
            assert!(!target.join("escape-link").exists());
            assert_eq!(
                std::fs::metadata(target.join("ssh"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            assert_eq!(
                std::fs::metadata(target.join("ssh/id_ed25519"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(target.join("ssh/known_hosts.json"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(target.join("ssh/id_ed25519.pub"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o644
            );
        }

        // Subsequent launch is idempotent and does not resurrect files the user later deleted
        std::fs::remove_file(target.join("projects.json")).unwrap();
        let second = SshStore::migrate_legacy_config_dir(&target);
        assert!(second.already_migrated);
        assert!(!second.migrated);
        assert_eq!(second.copied_files, 0);
        assert!(!target.join("projects.json").exists());

        // Same-directory guard is a no-op
        let same_report = migrate_legacy_config_dir_between(&legacy, &legacy);
        assert!(!same_report.migrated);
        assert_eq!(same_report.copied_files, 0);

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_config_migration_rewrites_installed_plugin_root_path_and_preserves_dev() {
        let root = std::env::temp_dir().join(format!("anticode-mig-plugins-{}", Uuid::new_v4()));
        let legacy = root.join(LEGACY_APP_IDENTIFIER);
        let target = root.join(APP_IDENTIFIER);
        let installed_a = legacy.join("plugins/installed/com.example.alpha");
        let installed_b = legacy.join("plugins/installed/com.example.beta");
        std::fs::create_dir_all(&installed_a).unwrap();
        std::fs::create_dir_all(&installed_b).unwrap();
        std::fs::write(installed_a.join("plugin.json"), r#"{"id":"com.example.alpha"}"#).unwrap();
        std::fs::write(installed_b.join("plugin.json"), r#"{"id":"com.example.beta"}"#).unwrap();

        let canon_installed_b =
            std::fs::canonicalize(&installed_b).unwrap_or_else(|_| installed_b.clone());
        let dev_path = root.join("external-dev-plugin");
        let state_json = serde_json::json!({
            "version": 1,
            "plugins": {
                "com.example.alpha": {
                    "id": "com.example.alpha",
                    "source": "installed",
                    "trusted": false,
                    "status": "enabled",
                    "rootPath": installed_a.to_string_lossy().into_owned(),
                    "grantedPermissions": ["theme.tokens"]
                },
                "com.example.beta": {
                    "id": "com.example.beta",
                    "source": "installed",
                    "trusted": true,
                    "status": "disabled",
                    "rootPath": canon_installed_b.to_string_lossy().into_owned(),
                    "grantedPermissions": []
                },
                "com.example.dev": {
                    "id": "com.example.dev",
                    "source": "dev",
                    "trusted": false,
                    "status": "enabled",
                    "rootPath": dev_path.to_string_lossy().into_owned(),
                    "grantedPermissions": []
                }
            }
        });
        std::fs::write(
            legacy.join("plugins/state.json"),
            serde_json::to_vec_pretty(&state_json).unwrap(),
        )
        .unwrap();

        let report = migrate_legacy_config_dir_between(&legacy, &target);
        assert!(report.migrated);
        assert!(report.errors.is_empty(), "errors: {:?}", report.errors);

        let migrated_raw = std::fs::read_to_string(target.join("plugins/state.json")).unwrap();
        let migrated: serde_json::Value = serde_json::from_str(&migrated_raw).unwrap();
        let expected_a = std::fs::canonicalize(target.join("plugins/installed/com.example.alpha"))
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let expected_b = std::fs::canonicalize(target.join("plugins/installed/com.example.beta"))
            .unwrap()
            .to_string_lossy()
            .into_owned();

        assert_eq!(
            migrated["plugins"]["com.example.alpha"]["rootPath"].as_str(),
            Some(expected_a.as_str())
        );
        assert_eq!(
            migrated["plugins"]["com.example.beta"]["rootPath"].as_str(),
            Some(expected_b.as_str())
        );
        // Dev plugin rootPath must remain untouched
        assert_eq!(
            migrated["plugins"]["com.example.dev"]["rootPath"].as_str(),
            Some(dev_path.to_string_lossy().as_ref())
        );
        // Legacy state.json remains unmodified
        let legacy_after: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(legacy.join("plugins/state.json")).unwrap())
                .unwrap();
        assert_eq!(
            legacy_after["plugins"]["com.example.alpha"]["rootPath"].as_str(),
            Some(installed_a.to_string_lossy().as_ref())
        );

        // Pre-existing target plugins/state.json must NEVER be overwritten or rewritten
        let target2 = root.join("target2").join(APP_IDENTIFIER);
        std::fs::create_dir_all(target2.join("plugins")).unwrap();
        let existing_state = r#"{"version":1,"plugins":{"keep":{"id":"keep","source":"installed","trusted":false,"status":"enabled","rootPath":"/keep/path"}}}"#;
        std::fs::write(target2.join("plugins/state.json"), existing_state).unwrap();
        let report2 = migrate_legacy_config_dir_between(&legacy, &target2);
        assert!(report2.migrated);
        assert_eq!(
            std::fs::read_to_string(target2.join("plugins/state.json")).unwrap(),
            existing_state
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_sibling_dir_migration_handles_separate_data_dir_without_config_fallback() {
        let root = std::env::temp_dir().join(format!("anticode-mig-data-{}", Uuid::new_v4()));
        let share = root.join("share");
        let legacy_data = share.join(LEGACY_APP_IDENTIFIER);
        let target_data = share.join(APP_IDENTIFIER);

        std::fs::create_dir_all(legacy_data.join("btw")).unwrap();
        std::fs::create_dir_all(legacy_data.join("conversation_snapshots")).unwrap();
        std::fs::write(legacy_data.join("btw/thread-1.json"), r#"{"id":"t1"}"#).unwrap();
        std::fs::write(legacy_data.join("composer-drafts.sqlite"), b"sqlite-bytes").unwrap();
        std::fs::write(
            legacy_data.join("conversation_snapshots/2026-12-17.json"),
            r#"{"count":3}"#,
        )
        .unwrap();

        let report = SshStore::migrate_legacy_sibling_dir(&target_data);
        assert!(report.legacy_found);
        assert!(report.migrated);
        assert!(report.errors.is_empty(), "errors: {:?}", report.errors);
        assert_eq!(report.copied_files, 3);
        assert_eq!(
            std::fs::read_to_string(target_data.join("btw/thread-1.json")).unwrap(),
            r#"{"id":"t1"}"#
        );
        assert_eq!(
            std::fs::read(target_data.join("composer-drafts.sqlite")).unwrap(),
            b"sqlite-bytes"
        );
        assert_eq!(
            std::fs::read_to_string(target_data.join("conversation_snapshots/2026-12-17.json"))
                .unwrap(),
            r#"{"count":3}"#
        );

        // Idempotent on second call
        let second = SshStore::migrate_legacy_sibling_dir(&target_data);
        assert!(second.already_migrated);
        assert_eq!(second.copied_files, 0);

        // Non-standard directory name returns None from legacy_sibling_dir_for and does NOT fall back
        let nonstandard = root.join("custom-data-dir");
        assert_eq!(SshStore::legacy_sibling_dir_for(&nonstandard), None);
        let no_fallback = SshStore::migrate_legacy_sibling_dir(&nonstandard);
        assert!(!no_fallback.legacy_found);
        assert!(!no_fallback.migrated);
        assert_eq!(no_fallback.copied_files, 0);
        assert!(!nonstandard.exists());

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn sanitizes_response_language_consistently() {
        assert_eq!(sanitize_response_language(""), "");
        assert_eq!(sanitize_response_language("   \t\n "), "");
        assert_eq!(sanitize_response_language("auto"), "");
        assert_eq!(sanitize_response_language(" DEFAULT "), "");
        assert_eq!(
            sanitize_response_language("  Simplified\t\nChinese  (简体中文) "),
            "Simplified Chinese (简体中文)"
        );
        assert_eq!(
            sanitize_response_language("<tag>日本語</tag>\u{0007}"),
            "tag日本語/tag"
        );
        let overlong = "中".repeat(120);
        assert_eq!(sanitize_response_language(&overlong).chars().count(), 100);

        let mut settings = AppSettings {
            response_language: "  Français  ".to_owned(),
            ..AppSettings::default()
        };
        settings.sanitize();
        assert_eq!(settings.response_language, "Français");
    }

    #[test]
    fn app_settings_notification_defaults_partial_events_and_sanitization() {
        let partial: AppSettings = serde_json::from_str(
            r#"{"notificationsEnabled":true,"notificationEvents":{"approval":false}}"#,
        )
        .unwrap();
        assert!(partial.notifications_enabled);
        assert!(!partial.notification_events.approval);
        assert!(partial.notification_events.finished);
        assert_eq!(partial.notification_when, "unfocused");
        assert_eq!(partial.notification_sound, "chime");
        assert!(partial.notification_dock_badge);

        let mut s = AppSettings {
            notification_when: "  ALWAYS ".into(),
            notification_sound: "  PING ".into(),
            ..AppSettings::default()
        };
        s.sanitize();
        assert_eq!(s.notification_when, "always");
        assert_eq!(s.notification_sound, "ping");

        s.notification_when = "never-valid".into();
        s.notification_sound = "SYSTEM:  Soft Bell ".into();
        s.sanitize();
        assert_eq!(s.notification_when, "unfocused");
        assert_eq!(s.notification_sound, "system:Soft Bell");

        for bad_sound in [
            "",
            "custom",
            "system:",
            "system:   ",
            "system:../Glass",
            "system:a/b",
            r"system:a\b",
            "system:.hidden",
            "system:Glass\0.aiff",
            "system:Glass\nping",
        ] {
            s.notification_sound = bad_sound.into();
            s.sanitize();
            assert_eq!(s.notification_sound, "chime", "input={bad_sound:?}");
        }

        s.notification_sound = "NONE".into();
        s.sanitize();
        assert_eq!(s.notification_sound, "none");
    }

    #[tokio::test]
    async fn ls_proxy_config_validation_env_plan_redaction_and_host_migration() {
        assert_eq!(
            validate_ls_proxy_url("  http://127.0.0.1:7890  ").unwrap(),
            "http://127.0.0.1:7890"
        );
        assert_eq!(
            validate_ls_proxy_url("socks5h://u:p@127.0.0.1:7891").unwrap(),
            "socks5h://u:p@127.0.0.1:7891"
        );
        assert!(validate_ls_proxy_url("").is_err());
        assert!(validate_ls_proxy_url("ftp://127.0.0.1:21").is_err());
        assert!(validate_ls_proxy_url("http://127.0.0.1:7890 bad").is_err());
        assert!(validate_ls_proxy_url("http://127.0.0.1:7890\nfoo").is_err());

        assert_eq!(
            redact_proxy_url("http://alice:s3cr3t@127.0.0.1:7890"),
            "http://alice:***@127.0.0.1:7890"
        );
        assert_eq!(
            redact_proxy_url("socks5h://bob:p@ss@proxy.local:1080"),
            "socks5h://bob:***@proxy.local:1080"
        );
        assert_eq!(
            redact_proxy_url("http://127.0.0.1:7890"),
            "http://127.0.0.1:7890"
        );

        assert_eq!(
            merge_no_proxy_with_loopback(" *.corp.local , localhost, 10.0.0.0/8, *.CORP.LOCAL "),
            "127.0.0.1,localhost,::1,.localhost,*.corp.local,10.0.0.0/8"
        );

        let sys_cfg = LsProxyConfig::default();
        assert!(sys_cfg.env_plan().set.is_empty());
        assert!(sys_cfg.env_plan().unset.is_empty());
        assert!(sys_cfg.stdin_control_payload().is_none());

        let direct_cfg = LsProxyConfig {
            mode: LsProxyMode::Direct,
            url: String::new(),
            no_proxy: String::new(),
        };
        let direct_plan = direct_cfg.env_plan();
        assert!(direct_plan.unset.contains(&"HTTP_PROXY".to_owned()));
        assert!(direct_plan.unset.contains(&"HTTPS_PROXY".to_owned()));
        assert!(direct_plan.unset.contains(&"ALL_PROXY".to_owned()));
        assert!(direct_plan.unset.contains(&"AGY_LLM_GATEWAY_PROXY_URL".to_owned()));
        assert!(direct_plan.set.contains(&("NO_PROXY".to_owned(), "*".to_owned())));
        assert!(direct_plan.set.contains(&("no_proxy".to_owned(), "*".to_owned())));
        assert_eq!(
            direct_cfg.stdin_control_payload().as_deref(),
            Some(&b"direct\n\n*\n"[..])
        );

        let custom_cfg = LsProxyConfig {
            mode: LsProxyMode::Custom,
            url: "socks5h://u:secret@127.0.0.1:7891".into(),
            no_proxy: "internal.corp".into(),
        };
        let custom_plan = custom_cfg.env_plan();
        assert!(custom_plan.unset.contains(&"AGY_LLM_GATEWAY_PROXY_URL".to_owned()));
        assert!(custom_plan.set.contains(&(
            "HTTPS_PROXY".to_owned(),
            "socks5h://u:secret@127.0.0.1:7891".to_owned()
        )));
        assert!(custom_plan.set.contains(&(
            "NO_PROXY".to_owned(),
            "127.0.0.1,localhost,::1,.localhost,internal.corp".to_owned()
        )));
        let rt = custom_cfg.runtime_state();
        assert_eq!(rt.mode, LsProxyMode::Custom);
        assert_eq!(rt.display_url, "socks5h://u:***@127.0.0.1:7891");
        assert!(!rt.display_url.contains("secret"));
        assert_eq!(
            custom_cfg.log_summary(),
            "custom(socks5h://u:***@127.0.0.1:7891)"
        );

        // Changing only password must change fingerprint while display_url stays redacted
        let custom_cfg2 = LsProxyConfig {
            mode: LsProxyMode::Custom,
            url: "socks5h://u:secret2@127.0.0.1:7891".into(),
            no_proxy: "internal.corp".into(),
        };
        assert_ne!(custom_cfg.fingerprint(), custom_cfg2.fingerprint());
        assert_eq!(
            custom_cfg.runtime_state().display_url,
            custom_cfg2.runtime_state().display_url
        );

        // Cross-language FNV-1a vectors match src/lib/lsProxyView.ts
        assert_eq!(sys_cfg.fingerprint(), "bfb559c71c56b4fc");
        assert_eq!(direct_cfg.fingerprint(), "1ef2d34570fda3fc");
        assert_eq!(
            LsProxyConfig {
                mode: LsProxyMode::Custom,
                url: "http://127.0.0.1:7890".into(),
                no_proxy: "internal.corp".into(),
            }
            .fingerprint(),
            "b9a751138b88a96c"
        );

        // Store validation & host alias rename migration
        let dir = std::env::temp_dir().join(format!("anticode-ls-proxy-test-{}", Uuid::new_v4()));
        let store = SshStore::new(dir.clone());
        let mut invalid = AppSettings::default();
        invalid.host_ls_proxies.insert(
            "local".into(),
            LsProxyConfig {
                mode: LsProxyMode::Custom,
                url: "not-a-valid-url".into(),
                no_proxy: String::new(),
            },
        );
        assert!(store.save_settings(invalid).await.is_err());

        let mut valid = AppSettings::default();
        valid.default_target = "old-box".into();
        valid.host_ls_proxies.insert("old-box".into(), custom_cfg.clone());
        let saved = store.save_settings(valid).await.unwrap();
        assert_eq!(saved.effective_ls_proxy("old-box"), custom_cfg);

        store
            .update_default_target_if_matches("old-box", "new-box")
            .await
            .unwrap();
        let migrated = store.get_settings().await.unwrap();
        assert_eq!(migrated.default_target, "new-box");
        assert_eq!(migrated.effective_ls_proxy("old-box").mode, LsProxyMode::System);
        assert_eq!(migrated.effective_ls_proxy("new-box"), custom_cfg);

        // Deleting host migrates default_target back to local and removes host override
        store
            .update_default_target_if_matches("new-box", LOCAL_ALIAS)
            .await
            .unwrap();
        let cleaned = store.get_settings().await.unwrap();
        assert_eq!(cleaned.default_target, LOCAL_ALIAS);
        assert!(!cleaned.host_ls_proxies.contains_key("new-box"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn app_settings_browser_engine_mode_defaults_sanitizes_and_roundtrips() {
        // Legacy settings JSON without `browserEngineMode` falls back to `"native"`.
        let legacy: AppSettings = serde_json::from_str(r#"{"autoConnect":true}"#).unwrap();
        assert_eq!(legacy.browser_engine_mode, "native");

        // Sanitization allows only `"native"` or `"chrome"`, normalizing case/whitespace.
        assert_eq!(sanitize_browser_engine_mode("  CHROME "), "chrome");
        assert_eq!(sanitize_browser_engine_mode("native"), "native");
        assert_eq!(sanitize_browser_engine_mode("cdp"), "native");
        assert_eq!(sanitize_browser_engine_mode(""), "native");
        assert_eq!(sanitize_browser_engine_mode("invalid-engine"), "native");

        let dir = std::env::temp_dir().join(format!("agd-brw-mode-{}", Uuid::new_v4()));
        let store = SshStore::new(dir.clone());

        let saved_chrome = store
            .save_settings(AppSettings {
                browser_engine_mode: "  Chrome  ".into(),
                ..AppSettings::default()
            })
            .await
            .unwrap();
        assert_eq!(saved_chrome.browser_engine_mode, "chrome");
        let reloaded = store.get_settings().await.unwrap();
        assert_eq!(reloaded.browser_engine_mode, "chrome");

        let saved_invalid = store
            .save_settings(AppSettings {
                browser_engine_mode: "webkit-custom".into(),
                ..reloaded
            })
            .await
            .unwrap();
        assert_eq!(saved_invalid.browser_engine_mode, "native");
        assert_eq!(
            store.get_settings().await.unwrap().browser_engine_mode,
            "native"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn keyboard_interactive_prompt_classification_and_banner_merge() {
        let pw_field = vec![SshAuthPromptField {
            prompt: "Password: ".into(),
            echo: false,
        }];
        assert!(should_auto_fill_password_prompt("", "", &pw_field));
        assert!(should_auto_fill_password_prompt(
            "",
            "Authenticate for alice",
            &[SshAuthPromptField {
                prompt: "alice@host's password: ".into(),
                echo: false,
            }]
        ));
        // Must NEVER auto-fill OTP / 2FA / echoed / multi-field prompts
        assert!(!should_auto_fill_password_prompt(
            "",
            "",
            &[SshAuthPromptField {
                prompt: "Verification code: ".into(),
                echo: false,
            }]
        ));
        assert!(!should_auto_fill_password_prompt(
            "Google Authenticator",
            "",
            &pw_field
        ));
        assert!(!should_auto_fill_password_prompt(
            "",
            "Enter 6-digit OTP code",
            &pw_field
        ));
        assert!(!should_auto_fill_password_prompt(
            "",
            "",
            &[SshAuthPromptField {
                prompt: "One-time password: ".into(),
                echo: false,
            }]
        ));
        assert!(!should_auto_fill_password_prompt(
            "",
            "",
            &[SshAuthPromptField {
                prompt: "请输入动态验证码：".into(),
                echo: false,
            }]
        ));
        assert!(!should_auto_fill_password_prompt(
            "",
            "",
            &[SshAuthPromptField {
                prompt: "Password: ".into(),
                echo: true,
            }]
        ));
        assert!(!should_auto_fill_password_prompt(
            "",
            "",
            &[
                SshAuthPromptField {
                    prompt: "Password: ".into(),
                    echo: false,
                },
                SshAuthPromptField {
                    prompt: "OTP: ".into(),
                    echo: false,
                },
            ]
        ));

        assert_eq!(
            merge_prompt_instructions(
                &["Duo 2FA".into(), "Use app".into()],
                "Enter passcode"
            ),
            "Duo 2FA\n\nUse app\n\nEnter passcode"
        );
        assert_eq!(
            merge_prompt_instructions(&["Banner".into()], "Banner"),
            "Banner"
        );

        let normalized = SensitiveAnswers::new(vec!["123456".into()]).into_normalized(2);
        assert_eq!(normalized, vec!["123456".to_owned(), String::new()]);
    }

    #[tokio::test]
    async fn auth_broker_submits_cancels_times_out_and_emits_closed() {
        let broker = Arc::new(SshAuthBroker::default());
        let events: Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));

        let make_req = |id: &str| SshAuthPromptEvent {
            request_id: id.into(),
            host_alias: "bastion".into(),
            hostname: "127.0.0.1".into(),
            port: 22,
            user: "alice".into(),
            round: 1,
            name: String::new(),
            instructions: "Enter OTP".into(),
            prompts: vec![SshAuthPromptField {
                prompt: "Verification code: ".into(),
                echo: false,
            }],
        };

        // Without emitter it fails immediately instead of hanging
        assert!(
            broker
                .request_answers(make_req("no-emitter"), Duration::from_millis(50))
                .await
                .is_err()
        );

        // Register emitter that captures events and responds asynchronously
        let events_clone = Arc::clone(&events);
        let broker_clone = Arc::clone(&broker);
        broker.set_emitter(Arc::new(move |ev, payload| {
            events_clone
                .lock()
                .unwrap()
                .push((ev.to_owned(), payload.clone()));
            if ev == SSH_AUTH_PROMPT_EVENT
                && let Some(id) = payload.get("requestId").and_then(|v| v.as_str())
            {
                let id = id.to_owned();
                let b = Arc::clone(&broker_clone);
                if id == "req-ok" {
                    tokio::spawn(async move {
                        b.respond(&id, SshAuthReply::Submit(SensitiveAnswers::new(vec!["654321".into()])));
                    });
                } else if id == "req-cancel" {
                    tokio::spawn(async move {
                        b.respond(&id, SshAuthReply::Cancel);
                    });
                }
            }
        }));

        // Submit path
        let reply = broker
            .request_answers(make_req("req-ok"), Duration::from_secs(2))
            .await
            .unwrap();
        match reply {
            SshAuthReply::Submit(ans) => assert_eq!(ans.into_normalized(1), vec!["654321"]),
            SshAuthReply::Cancel => panic!("expected Submit"),
        }

        // Cancel path
        let cancel_reply = broker
            .request_answers(make_req("req-cancel"), Duration::from_secs(2))
            .await
            .unwrap();
        assert!(matches!(cancel_reply, SshAuthReply::Cancel));

        // Timeout path
        let timeout_err = broker
            .request_answers(make_req("req-timeout"), Duration::from_millis(40))
            .await;
        assert!(timeout_err.is_err());

        let recorded = events.lock().unwrap();
        let closed_reasons: Vec<(String, String)> = recorded
            .iter()
            .filter(|(ev, _)| ev == SSH_AUTH_PROMPT_CLOSED_EVENT)
            .map(|(_, val)| {
                (
                    val["requestId"].as_str().unwrap_or("").to_owned(),
                    val["reason"].as_str().unwrap_or("").to_owned(),
                )
            })
            .collect();
        assert!(closed_reasons.contains(&("req-ok".into(), "completed".into())));
        assert!(closed_reasons.contains(&("req-cancel".into(), "cancelled".into())));
        assert!(closed_reasons.contains(&("req-timeout".into(), "timeout".into())));
    }

    #[derive(Clone, Copy)]
    enum Mock2FaMode {
        PublicKeyPlusBannerAndOtp,
        PamPasswordThenOtp,
    }

    struct Mock2FaServerHandler {
        mode: Mock2FaMode,
        expected_pubkey: Option<keys::PublicKey>,
        expected_password: String,
        expected_otp: String,
        pubkey_passed: bool,
        kbd_stage: u8,
    }

    impl russh::server::Handler for Mock2FaServerHandler {
        type Error = russh::Error;

        async fn auth_publickey(
            &mut self,
            _user: &str,
            key: russh::server::VerifiedPublicKey<'_>,
        ) -> std::result::Result<russh::server::Auth, Self::Error> {
            match self.mode {
                Mock2FaMode::PublicKeyPlusBannerAndOtp => {
                    if self
                        .expected_pubkey
                        .as_ref()
                        .is_some_and(|exp| exp.key_data() == key.public_key.key_data())
                    {
                        self.pubkey_passed = true;
                        let mut methods = MethodSet::empty();
                        methods.push(MethodKind::KeyboardInteractive);
                        return Ok(russh::server::Auth::Reject {
                            proceed_with_methods: Some(methods),
                            partial_success: true,
                        });
                    }
                    Ok(russh::server::Auth::reject())
                }
                Mock2FaMode::PamPasswordThenOtp => Ok(russh::server::Auth::reject()),
            }
        }

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> std::result::Result<russh::server::Auth, Self::Error> {
            // Simulate OpenSSH PAM-only server (`PasswordAuthentication no`, `KbdInteractiveAuthentication yes`).
            let mut methods = MethodSet::empty();
            methods.push(MethodKind::KeyboardInteractive);
            Ok(russh::server::Auth::Reject {
                proceed_with_methods: Some(methods),
                partial_success: false,
            })
        }

        async fn auth_keyboard_interactive<'a>(
            &'a mut self,
            _user: &str,
            _submethods: &str,
            response: Option<russh::server::Response<'a>>,
        ) -> std::result::Result<russh::server::Auth, Self::Error> {
            let answers: Vec<String> = match response {
                Some(resp) => resp
                    .map(|item| String::from_utf8_lossy(&item).into_owned())
                    .collect(),
                None => Vec::new(),
            };

            match self.mode {
                Mock2FaMode::PublicKeyPlusBannerAndOtp => {
                    if !self.pubkey_passed {
                        return Ok(russh::server::Auth::reject());
                    }
                    match self.kbd_stage {
                        0 => {
                            // First send an RFC 4256 empty-prompt banner round.
                            self.kbd_stage = 1;
                            Ok(russh::server::Auth::Partial {
                                name: Cow::Borrowed("2FA Notice"),
                                instructions: Cow::Borrowed("Open your authenticator app."),
                                prompts: Cow::Borrowed(&[]),
                            })
                        }
                        1 => {
                            self.kbd_stage = 2;
                            Ok(russh::server::Auth::Partial {
                                name: Cow::Borrowed(""),
                                instructions: Cow::Borrowed(""),
                                prompts: Cow::Borrowed(&[(
                                    Cow::Borrowed("Verification code: "),
                                    false,
                                )]),
                            })
                        }
                        _ => {
                            if answers.first().map(String::as_str)
                                == Some(self.expected_otp.as_str())
                            {
                                Ok(russh::server::Auth::Accept)
                            } else {
                                Ok(russh::server::Auth::reject())
                            }
                        }
                    }
                }
                Mock2FaMode::PamPasswordThenOtp => match self.kbd_stage {
                    0 => {
                        self.kbd_stage = 1;
                        Ok(russh::server::Auth::Partial {
                            name: Cow::Borrowed(""),
                            instructions: Cow::Borrowed(""),
                            prompts: Cow::Borrowed(&[(Cow::Borrowed("Password: "), false)]),
                        })
                    }
                    1 => {
                        if answers.first().map(String::as_str)
                            != Some(self.expected_password.as_str())
                        {
                            return Ok(russh::server::Auth::reject());
                        }
                        self.kbd_stage = 2;
                        Ok(russh::server::Auth::Partial {
                            name: Cow::Borrowed("Two-Factor"),
                            instructions: Cow::Borrowed("Enter 6-digit OTP"),
                            prompts: Cow::Borrowed(&[(
                                Cow::Borrowed("Verification code: "),
                                false,
                            )]),
                        })
                    }
                    _ => {
                        if answers.first().map(String::as_str) == Some(self.expected_otp.as_str()) {
                            Ok(russh::server::Auth::Accept)
                        } else {
                            Ok(russh::server::Auth::reject())
                        }
                    }
                },
            }
        }
    }

    async fn spawn_mock_2fa_server(
        mode: Mock2FaMode,
        expected_pubkey: Option<keys::PublicKey>,
        expected_password: &str,
        expected_otp: &str,
    ) -> (u16, KnownHostRecord) {
        let (server_pem, server_pub_openssh) = generate_ed25519_keypair().unwrap();
        let server_key = keys::decode_secret_key(&server_pem, None).unwrap();
        let server_pub = keys::PublicKey::from_openssh(server_pub_openssh.trim()).unwrap();

        let mut cfg = russh::server::Config::default();
        cfg.keys.push(server_key);
        cfg.auth_rejection_time = Duration::from_millis(10);
        cfg.auth_rejection_time_initial = Some(Duration::from_millis(0));
        let cfg = Arc::new(cfg);

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let known = KnownHostRecord {
            endpoint: endpoint_key("127.0.0.1", port),
            hostname: "127.0.0.1".into(),
            port,
            algorithm: server_pub.algorithm().as_str().to_owned(),
            fingerprint: server_pub.fingerprint(keys::HashAlg::Sha256).to_string(),
            public_key: server_pub.to_openssh().unwrap(),
        };

        let expected_password = expected_password.to_owned();
        let expected_otp = expected_otp.to_owned();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let handler = Mock2FaServerHandler {
                    mode,
                    expected_pubkey: expected_pubkey.clone(),
                    expected_password: expected_password.clone(),
                    expected_otp: expected_otp.clone(),
                    pubkey_passed: false,
                    kbd_stage: 0,
                };
                let cfg_clone = Arc::clone(&cfg);
                tokio::spawn(async move {
                    if let Ok(session) = russh::server::run_stream(cfg_clone, stream, handler).await {
                        let _ = session.await;
                    }
                });
            }
        });

        (port, known)
    }

    #[tokio::test]
    async fn ssh_connect_publickey_plus_otp_2fa_e2e() {
        let (dir, store) = temp_store();
        let pub_openssh = store.app_public_key().await.unwrap();
        let client_pub = keys::PublicKey::from_openssh(&pub_openssh).unwrap();
        let (port, known) = spawn_mock_2fa_server(
            Mock2FaMode::PublicKeyPlusBannerAndOtp,
            Some(client_pub),
            "",
            "246810",
        )
        .await;

        let broker = Arc::new(SshAuthBroker::default());
        let seen_prompts: Arc<std::sync::Mutex<Vec<SshAuthPromptEvent>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_clone = Arc::clone(&seen_prompts);
        let broker_clone = Arc::clone(&broker);
        broker.set_emitter(Arc::new(move |ev, payload| {
            if ev == SSH_AUTH_PROMPT_EVENT
                && let Ok(parsed) = serde_json::from_value::<SshAuthPromptEvent>(payload)
            {
                let req_id = parsed.request_id.clone();
                seen_clone.lock().unwrap().push(parsed);
                let b = Arc::clone(&broker_clone);
                tokio::spawn(async move {
                    b.respond(
                        &req_id,
                        SshAuthReply::Submit(SensitiveAnswers::new(vec!["246810".into()])),
                    );
                });
            }
        }));

        let settings = SshSettings {
            host: Host {
                alias: "otp-key".into(),
                label: "otp-key".into(),
                kind: TargetKind::Ssh,
                hostname: "127.0.0.1".into(),
                user: "alice".into(),
                port,
                wsl_distro: None,
                auth_method: Some(AuthMethod::AppKey),
                private_key_path: None,
                has_password: false,
                has_passphrase: false,
            },
            auth: ResolvedAuth::AppKey {
                private_key_path: store.app_private_key_path(),
            },
            expected_host_key: Some(known),
        };

        let handle = connect_with_broker(settings, &broker).await.unwrap();
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;

        let prompts = seen_prompts.lock().unwrap();
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts[0].round, 1);
        assert!(prompts[0].instructions.contains("Open your authenticator app."));
        assert_eq!(prompts[0].prompts[0].prompt, "Verification code: ");
        assert!(!prompts[0].prompts[0].echo);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ssh_connect_pam_password_and_otp_both_saved_and_empty_password_e2e() {
        let (port, known) =
            spawn_mock_2fa_server(Mock2FaMode::PamPasswordThenOtp, None, "top-secret", "998877")
                .await;

        // Case 1: Saved password -> round 1 Password auto-filled silently, round 2 OTP prompted once.
        let broker1 = Arc::new(SshAuthBroker::default());
        let seen1: Arc<std::sync::Mutex<Vec<SshAuthPromptEvent>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen1_clone = Arc::clone(&seen1);
        let broker1_clone = Arc::clone(&broker1);
        broker1.set_emitter(Arc::new(move |ev, payload| {
            if ev == SSH_AUTH_PROMPT_EVENT
                && let Ok(parsed) = serde_json::from_value::<SshAuthPromptEvent>(payload)
            {
                let req_id = parsed.request_id.clone();
                seen1_clone.lock().unwrap().push(parsed);
                let b = Arc::clone(&broker1_clone);
                tokio::spawn(async move {
                    b.respond(
                        &req_id,
                        SshAuthReply::Submit(SensitiveAnswers::new(vec!["998877".into()])),
                    );
                });
            }
        }));

        let make_settings = |pw: Option<&str>| SshSettings {
            host: Host {
                alias: "pam-2fa".into(),
                label: "pam-2fa".into(),
                kind: TargetKind::Ssh,
                hostname: "127.0.0.1".into(),
                user: "alice".into(),
                port,
                wsl_distro: None,
                auth_method: Some(AuthMethod::Password),
                private_key_path: None,
                has_password: pw.is_some(),
                has_passphrase: false,
            },
            auth: ResolvedAuth::Password {
                password: pw.map(str::to_owned),
            },
            expected_host_key: Some(known.clone()),
        };

        let h1 = connect_with_broker(make_settings(Some("top-secret")), &broker1)
            .await
            .unwrap();
        let _ = h1
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        {
            let prompts = seen1.lock().unwrap();
            assert_eq!(prompts.len(), 1, "only OTP round should prompt user");
            assert_eq!(prompts[0].prompts[0].prompt, "Verification code: ");
        }

        // Case 2: No saved password -> round 1 prompts Password, round 2 prompts OTP.
        let broker2 = Arc::new(SshAuthBroker::default());
        let seen2: Arc<std::sync::Mutex<Vec<SshAuthPromptEvent>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen2_clone = Arc::clone(&seen2);
        let broker2_clone = Arc::clone(&broker2);
        broker2.set_emitter(Arc::new(move |ev, payload| {
            if ev == SSH_AUTH_PROMPT_EVENT
                && let Ok(parsed) = serde_json::from_value::<SshAuthPromptEvent>(payload)
            {
                let req_id = parsed.request_id.clone();
                let round = parsed.round;
                seen2_clone.lock().unwrap().push(parsed);
                let b = Arc::clone(&broker2_clone);
                tokio::spawn(async move {
                    let answer = if round == 1 { "top-secret" } else { "998877" };
                    b.respond(
                        &req_id,
                        SshAuthReply::Submit(SensitiveAnswers::new(vec![answer.into()])),
                    );
                });
            }
        }));

        let h2 = connect_with_broker(make_settings(None), &broker2)
            .await
            .unwrap();
        let _ = h2
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        {
            let prompts = seen2.lock().unwrap();
            assert_eq!(prompts.len(), 2);
            assert_eq!(prompts[0].round, 1);
            assert_eq!(prompts[0].prompts[0].prompt, "Password: ");
            assert_eq!(prompts[1].round, 2);
            assert_eq!(prompts[1].prompts[0].prompt, "Verification code: ");
        }

        // Case 3: Mid-flow cancellation aborts cleanly with SSH_AUTH_CANCELLED_MESSAGE.
        let broker3 = Arc::new(SshAuthBroker::default());
        let broker3_clone = Arc::clone(&broker3);
        broker3.set_emitter(Arc::new(move |ev, payload| {
            if ev == SSH_AUTH_PROMPT_EVENT
                && let Some(req_id) = payload.get("requestId").and_then(|v| v.as_str())
            {
                let req_id = req_id.to_owned();
                let b = Arc::clone(&broker3_clone);
                tokio::spawn(async move {
                    b.respond(&req_id, SshAuthReply::Cancel);
                });
            }
        }));
        let err = match connect_with_broker(make_settings(None), &broker3).await {
            Ok(_) => panic!("expected cancelled SSH authentication error"),
            Err(err) => err,
        };
        assert!(
            format!("{err:#}").contains(SSH_AUTH_CANCELLED_MESSAGE),
            "unexpected error: {err:#}"
        );
    }
}
