use crate::{
    files::run_remote_shell,
    ssh::{ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::fs;
use uuid::Uuid;

const DIAG_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_CONFIG_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LOG_TAIL_BYTES: u64 = 2 * 1024 * 1024;
const MAX_LOG_TAIL_LINES: usize = 5000;
const MAX_DESC_CHARS: usize = 180;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServerItem {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub enabled: bool,
    pub source_path: String,
    pub status_note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomItem {
    pub name: String,
    pub kind: String,
    pub path: String,
    pub description: String,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub is_builtin: bool,
    #[serde(default)]
    pub is_symlink: bool,
    #[serde(default)]
    pub is_managed: bool,
    #[serde(default)]
    pub force_disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_from_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_from_marketplace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_from_version: Option<String>,
}

impl CustomItem {
    fn basic(name: String, kind: String, path: String, description: String, enabled: bool) -> Self {
        Self {
            name,
            kind,
            path,
            description,
            enabled,
            plugin_id: None,
            is_builtin: false,
            is_symlink: false,
            is_managed: false,
            force_disabled: false,
            disabled_reason: None,
            version: None,
            installed_from_id: None,
            installed_from_marketplace: None,
            installed_from_version: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LsPluginActionResult {
    pub plugin_id: String,
    pub used_ls_rpc: bool,
    pub refreshed_mcp: bool,
    pub removed_symlink: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomizationInventory {
    pub mcp_servers: Vec<McpServerItem>,
    pub skills: Vec<CustomItem>,
    pub rules: Vec<CustomItem>,
    pub workflows: Vec<CustomItem>,
    pub plugins: Vec<CustomItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OrphanConversation {
    pub cascade_id: String,
    pub path: String,
    pub size_bytes: u64,
    pub modified_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotResult {
    pub snapshot_path: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeResult {
    pub ok: bool,
    pub resolved_path: String,
    pub message: String,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_requirement: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpAuthRequirement {
    Unspecified,
    None,
    OAuth,
}

impl McpAuthRequirement {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unspecified => "unspecified",
            Self::None => "none",
            Self::OAuth => "oauth",
        }
    }
}

/// Parse `ProbeMcpServerAuthResponse.requirement` (supports string enum and numeric 0/1/2).
pub fn parse_probe_mcp_server_auth_response(response: &Value) -> McpAuthRequirement {
    let Some(raw) = response.get("requirement") else {
        return McpAuthRequirement::Unspecified;
    };
    if let Some(s) = raw.as_str() {
        match s.trim().to_ascii_uppercase().as_str() {
            "MCP_SERVER_AUTH_REQUIREMENT_NONE" | "NONE" => McpAuthRequirement::None,
            "MCP_SERVER_AUTH_REQUIREMENT_OAUTH" | "OAUTH" => McpAuthRequirement::OAuth,
            _ => McpAuthRequirement::Unspecified,
        }
    } else if let Some(n) = raw.as_i64() {
        match n {
            1 => McpAuthRequirement::None,
            2 => McpAuthRequirement::OAuth,
            _ => McpAuthRequirement::Unspecified,
        }
    } else {
        McpAuthRequirement::Unspecified
    }
}

/// Returns true when an RPC error message indicates the method is unimplemented on an older LS.
pub fn is_rpc_unimplemented_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("unimplemented")
        || lower.contains("404")
        || lower.contains("not found")
        || lower.contains("unknown method")
}

pub fn is_rpc_unimplemented_error(err: &anyhow::Error) -> bool {
    is_rpc_unimplemented_message(&format!("{err:#}"))
}

/// Convert a `ProbeMcpServerAuth` RPC payload into a `McpProbeResult`.
/// Returns `None` for `Unspecified` so callers fall back to HTTP HEAD probing.
pub fn build_mcp_auth_probe_result(
    server_url: &str,
    response: &Value,
    latency_ms: u64,
) -> Option<McpProbeResult> {
    match parse_probe_mcp_server_auth_response(response) {
        McpAuthRequirement::OAuth => Some(McpProbeResult {
            ok: true,
            resolved_path: server_url.to_owned(),
            message: "HTTP 端点可达，需要 OAuth 授权登录".into(),
            latency_ms,
            auth_requirement: Some(McpAuthRequirement::OAuth.as_str().to_owned()),
        }),
        McpAuthRequirement::None => Some(McpProbeResult {
            ok: true,
            resolved_path: server_url.to_owned(),
            message: "HTTP 端点可达（无需额外认证）".into(),
            latency_ms,
            auth_requirement: Some(McpAuthRequirement::None.as_str().to_owned()),
        }),
        McpAuthRequirement::Unspecified => None,
    }
}

pub fn format_http_head_probe_message(status: u16) -> String {
    if matches!(status, 401 | 403) {
        format!("HTTP 端点可达，但需要认证（状态码 {status}）")
    } else {
        format!("HTTP 端点可达（状态码 {status}）")
    }
}

/// Probe a remote HTTP/HTTPS MCP server via an already-active LS session's `ProbeMcpServerAuth` RPC.
/// Silently returns `None` on `< 2.43.0` (`unimplemented`/404), `unspecified`, timeout, or errors
/// so the caller falls back to the standard HTTP HEAD probe without surfacing an error.
pub async fn probe_mcp_server_auth_via_ls(
    remote: &crate::remote::Remote,
    server_url: &str,
) -> Option<McpProbeResult> {
    let started = std::time::Instant::now();
    let rpc_timeout = Duration::from_secs(6);
    let resp = match tokio::time::timeout(
        rpc_timeout,
        remote.unary_with_timeout(
            "ProbeMcpServerAuth",
            json!({ "serverUrl": server_url }),
            rpc_timeout,
        ),
    )
    .await
    {
        Ok(Ok(val)) => val,
        Ok(Err(err)) => {
            if !is_rpc_unimplemented_error(&err) {
                crate::logging::info(&format!(
                    "ProbeMcpServerAuth fallback to HTTP HEAD for {server_url}: {err:#}"
                ));
            }
            return None;
        }
        Err(_) => {
            crate::logging::info(&format!(
                "ProbeMcpServerAuth timed out after {}s for {server_url}, falling back to HTTP HEAD",
                rpc_timeout.as_secs()
            ));
            return None;
        }
    };
    let latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    build_mcp_auth_probe_result(server_url, &resp, latency_ms)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageStats {
    pub log_path: String,
    pub log_bytes: u64,
    pub cache_bytes: u64,
    pub snapshots_bytes: u64,
    #[serde(default)]
    pub browser_runtime_bytes: u64,
    #[serde(default)]
    pub browser_profile_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheClearResult {
    pub cleared_bytes: u64,
    pub stats: StorageStats,
}

pub(crate) fn validate_data_dir_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("antigravity".to_owned());
    }
    ensure!(
        trimmed.len() <= 64
            && !trimmed.starts_with('.')
            && !trimmed.contains("..")
            && trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')),
        "Invalid data directory name '{raw}'."
    );
    Ok(trimmed.to_owned())
}

fn civil_from_days(days: i64) -> (i64, u64, u64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    (year, month, day)
}

pub(crate) fn format_unix_secs_iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}Z")
}

pub(crate) fn format_utc_date(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

fn system_time_to_iso8601(ts: SystemTime) -> String {
    let secs = ts.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    format_unix_secs_iso8601(secs)
}

fn truncate_text(raw: &str, max_chars: usize) -> String {
    let clean = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = clean.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}...")
    } else {
        head
    }
}

fn extract_markdown_metadata(content: &str) -> (Option<String>, String) {
    let mut name: Option<String> = None;
    let mut description = String::new();
    let mut lines = content.lines().peekable();

    if lines.peek().is_some_and(|l| l.trim() == "---") {
        lines.next();
        for line in lines.by_ref() {
            let trimmed = line.trim();
            if trimmed == "---" {
                break;
            }
            if let Some(val) = trimmed.strip_prefix("name:") {
                let unquoted = val.trim().trim_matches(|c| c == '"' || c == '\'').trim();
                if !unquoted.is_empty() {
                    name = Some(unquoted.to_owned());
                }
            } else if let Some(val) = trimmed.strip_prefix("description:") {
                let unquoted = val.trim().trim_matches(|c| c == '"' || c == '\'').trim();
                if !unquoted.is_empty() {
                    description = truncate_text(unquoted, MAX_DESC_CHARS);
                }
            }
        }
    }

    if description.is_empty() {
        for line in lines {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with("```") {
                continue;
            }
            let cleaned = trimmed.trim_start_matches('#').trim();
            if !cleaned.is_empty() {
                description = truncate_text(cleaned, MAX_DESC_CHARS);
                break;
            }
        }
    }

    (name, description)
}

pub(crate) fn parse_mcp_config_json(raw: &str, source_path: &str) -> Vec<McpServerItem> {
    let Ok(root) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(servers) = root.get("mcpServers").and_then(Value::as_object) else {
        return Vec::new();
    };

    let mut items = Vec::with_capacity(servers.len());
    for (name, entry) in servers {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let command = obj
            .get("command")
            .and_then(Value::as_str)
            .or_else(|| obj.get("serverUrl").and_then(Value::as_str))
            .or_else(|| obj.get("url").and_then(Value::as_str))
            .unwrap_or_default()
            .to_owned();
        let args = obj
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| {
                        v.as_str()
                            .map(str::to_owned)
                            .or_else(|| v.as_i64().map(|n| n.to_string()))
                            .or_else(|| v.as_bool().map(|b| b.to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let enabled = if let Some(disabled) = obj.get("disabled").and_then(Value::as_bool) {
            !disabled
        } else {
            obj.get("enabled").and_then(Value::as_bool).unwrap_or(true)
        };
        let is_remote_url = obj.contains_key("serverUrl") || obj.contains_key("url");
        let status_note = if !enabled {
            "已禁用".to_owned()
        } else if is_remote_url {
            "远程服务".to_owned()
        } else {
            "本地命令".to_owned()
        };
        items.push(McpServerItem {
            name: name.clone(),
            command,
            args,
            enabled,
            source_path: source_path.to_owned(),
            status_note,
        });
    }
    items.sort_by(|a, b| a.name.cmp(&b.name));
    items
}

pub fn toggle_mcp_server_in_json(
    raw_json: &str,
    name: &str,
    enabled: bool,
) -> Result<Option<String>> {
    let mut root: Value =
        serde_json::from_str(raw_json).context("Invalid JSON in mcp_config.json")?;
    let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) else {
        return Ok(None);
    };
    let Some(entry) = servers.get_mut(name) else {
        return Ok(None);
    };
    let obj = entry
        .as_object_mut()
        .with_context(|| format!("MCP server entry '{name}' is not a JSON object."))?;
    obj.insert("disabled".to_owned(), Value::Bool(!enabled));
    let mut formatted = serde_json::to_string_pretty(&root)?;
    formatted.push('\n');
    Ok(Some(formatted))
}

fn read_small_text(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_CONFIG_BYTES {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

fn dedup_path_key(path: &Path) -> String {
    std::fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn scan_markdown_items(
    dir: &Path,
    kind: &str,
    seen_paths: &mut HashSet<String>,
    out: &mut Vec<CustomItem>,
) {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = read_dir.filter_map(std::result::Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.starts_with('.') {
            continue;
        }
        // Follow symlinks so symlinked skill directories and rule/workflow files are discovered,
        // while broken symlinks fail metadata() and are skipped cleanly.
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.is_dir() && kind == "skill" {
            let skill_md = path.join("SKILL.md");
            let doc_path = if skill_md.is_file() {
                skill_md
            } else {
                path.clone()
            };
            if !seen_paths.insert(dedup_path_key(&doc_path)) {
                continue;
            }
            let path_str = doc_path.to_string_lossy().into_owned();
            let (fm_name, description) = read_small_text(&doc_path)
                .map(|c| extract_markdown_metadata(&c))
                .unwrap_or((None, String::new()));
            let enabled = !file_name.ends_with(".disabled");
            out.push(CustomItem::basic(
                fm_name.unwrap_or_else(|| file_name.trim_end_matches(".disabled").to_owned()),
                kind.to_owned(),
                path_str,
                description,
                enabled,
            ));
        } else if meta.is_file() {
            let lower = file_name.to_ascii_lowercase();
            let is_disabled = lower.ends_with(".disabled");
            let base = if is_disabled {
                &lower[..lower.len() - ".disabled".len()]
            } else {
                lower.as_str()
            };
            if !matches!(
                Path::new(base).extension().and_then(|e| e.to_str()),
                Some("md" | "txt" | "mdc")
            ) {
                continue;
            }
            if !seen_paths.insert(dedup_path_key(&path)) {
                continue;
            }
            let path_str = path.to_string_lossy().into_owned();
            let (fm_name, description) = read_small_text(&path)
                .map(|c| extract_markdown_metadata(&c))
                .unwrap_or((None, String::new()));
            let stem = Path::new(file_name.trim_end_matches(".disabled"))
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| file_name.clone());
            out.push(CustomItem::basic(
                fm_name.unwrap_or(stem),
                kind.to_owned(),
                path_str,
                description,
                !is_disabled,
            ));
        }
    }
}

pub fn validate_ls_plugin_id(raw: &str) -> Result<String> {
    ensure!(
        !raw.is_empty() && !raw.trim().is_empty(),
        "Invalid LS plugin ID: cannot be empty."
    );
    ensure!(
        raw.chars().count() <= 128,
        "Invalid LS plugin ID '{raw}': exceeds 128 characters."
    );
    ensure!(
        raw != "." && raw != ".." && !raw.starts_with('.'),
        "Invalid LS plugin ID '{raw}': cannot be '.'/'..' or start with '.'."
    );
    ensure!(
        !raw.chars()
            .any(|c| c == '/' || c == '\\' || c == '\0' || c.is_control()),
        "Invalid LS plugin ID '{raw}': contains forbidden path or control characters."
    );
    Ok(raw.to_owned())
}

fn is_builtin_plugin_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/").to_ascii_lowercase();
    normalized.contains("/builtin/plugins/") || normalized.ends_with("/builtin/plugins")
}

fn extract_plugin_id_from_path(path: &str) -> Option<String> {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return None;
    }
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn normalize_plugin_path_key(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_owned()
}

fn sort_plugin_items(plugins: &mut [CustomItem]) {
    plugins.sort_by(|a, b| {
        a.is_builtin
            .cmp(&b.is_builtin)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| {
                a.plugin_id
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.plugin_id.as_deref().unwrap_or(""))
            })
            .then_with(|| a.name.cmp(&b.name))
    });
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct PluginInstalledFrom {
    id: Option<String>,
    marketplace: Option<String>,
    version: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct PluginConfigEntry {
    enabled: Option<bool>,
    installed_from: PluginInstalledFrom,
}

fn non_empty_trimmed_str(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn extract_installed_from_object(obj: &Map<String, Value>) -> PluginInstalledFrom {
    PluginInstalledFrom {
        id: non_empty_trimmed_str(obj.get("id")),
        marketplace: non_empty_trimmed_str(obj.get("marketplace")),
        version: non_empty_trimmed_str(obj.get("version")),
    }
}

fn extract_installed_from(obj: &Map<String, Value>) -> PluginInstalledFrom {
    let direct = obj
        .get("installedFrom")
        .and_then(Value::as_object)
        .map(extract_installed_from_object)
        .unwrap_or_default();
    let nested = obj
        .get("userConfig")
        .and_then(Value::as_object)
        .and_then(|uc| uc.get("installedFrom"))
        .and_then(Value::as_object)
        .map(extract_installed_from_object)
        .unwrap_or_default();
    PluginInstalledFrom {
        id: direct.id.or(nested.id),
        marketplace: direct.marketplace.or(nested.marketplace),
        version: direct.version.or(nested.version),
    }
}

fn parse_plugin_config_from_config_json(raw: &str) -> HashMap<String, PluginConfigEntry> {
    let mut entries = HashMap::new();
    let Ok(root) = serde_json::from_str::<Value>(raw) else {
        return entries;
    };
    let Some(plugins) = root.get("plugins").and_then(Value::as_object) else {
        return entries;
    };
    for (plugin_id, entry) in plugins {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let enabled = obj.get("enabled").and_then(Value::as_bool);
        let installed_from = extract_installed_from(obj);
        if enabled.is_some()
            || installed_from.id.is_some()
            || installed_from.marketplace.is_some()
            || installed_from.version.is_some()
        {
            entries.insert(
                plugin_id.clone(),
                PluginConfigEntry {
                    enabled,
                    installed_from,
                },
            );
        }
    }
    entries
}

fn apply_plugin_manifest_json(
    val: &Value,
    display_name: &mut String,
    description: &mut String,
    enabled: &mut bool,
    version: &mut Option<String>,
) {
    if let Some(dn) = val
        .get("displayName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        *display_name = dn.to_owned();
    } else if let Some(n) = val
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        *display_name = n.to_owned();
    }
    if let Some(d) = val
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        *description = truncate_text(d, MAX_DESC_CHARS);
    }
    if let Some(v) = val
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        *version = Some(v.to_owned());
    }
    if let Some(dis) = val.get("disabled").and_then(Value::as_bool) {
        *enabled = !dis;
    } else if let Some(en) = val.get("enabled").and_then(Value::as_bool) {
        *enabled = en;
    }
}

fn scan_plugins_dir(
    dir: &Path,
    plugin_configs: &HashMap<String, PluginConfigEntry>,
    seen_paths: &mut HashSet<String>,
    out: &mut Vec<CustomItem>,
) {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = read_dir.filter_map(std::result::Result::ok).collect();
    entries.sort_by_key(|e| e.file_name());

    for entry in entries {
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.starts_with('.') {
            continue;
        }
        let Ok(lmeta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        let is_symlink = lmeta.file_type().is_symlink();
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        if !seen_paths.insert(dedup_path_key(&path)) {
            continue;
        }
        let path_str = path.to_string_lossy().into_owned();
        let plugin_id = file_name.clone();
        let is_managed = crate::browser::tunnel::is_managed_anticode_plugin(&plugin_id);
        let is_builtin = is_builtin_plugin_path(&path_str);
        let mut display_name = file_name.trim_end_matches(".disabled").to_owned();
        let mut description = String::new();
        let mut enabled = !file_name.ends_with(".disabled");
        let mut version: Option<String> = None;

        for manifest_name in ["plugin.json", "package.json", "manifest.json"] {
            let manifest_path = path.join(manifest_name);
            if let Some(raw) = read_small_text(&manifest_path)
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                apply_plugin_manifest_json(
                    &val,
                    &mut display_name,
                    &mut description,
                    &mut enabled,
                    &mut version,
                );
                break;
            }
        }
        let mut installed_from = PluginInstalledFrom::default();
        if let Some(cfg) = plugin_configs.get(&plugin_id) {
            if let Some(cfg_enabled) = cfg.enabled {
                enabled = cfg_enabled;
            }
            installed_from = cfg.installed_from.clone();
        }
        if description.is_empty()
            && let Some(readme) = read_small_text(&path.join("README.md"))
                .or_else(|| read_small_text(&path.join("SKILL.md")))
        {
            let (_, desc) = extract_markdown_metadata(&readme);
            description = desc;
        }

        out.push(CustomItem {
            name: display_name,
            kind: "plugin".to_owned(),
            path: path_str,
            description,
            enabled,
            plugin_id: Some(plugin_id),
            is_builtin,
            is_symlink,
            is_managed,
            force_disabled: false,
            disabled_reason: None,
            version,
            installed_from_id: installed_from.id,
            installed_from_marketplace: installed_from.marketplace,
            installed_from_version: installed_from.version,
        });
    }
}

/// Pure merge helper combining disk-discovered plugins with live LS `GetAllPlugins` response.
/// Extracts only lightweight metadata fields (never forwards large SKILL.md/readme payloads).
pub fn parse_and_merge_ls_plugins(plugins: &mut Vec<CustomItem>, resp: &Value) {
    if let Some(entries) = resp.get("plugins").and_then(Value::as_array) {
        for entry in entries {
            let Some(obj) = entry.as_object() else {
                continue;
            };
            let raw_name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let raw_display_name = obj
                .get("displayName")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let raw_path = obj
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let plugin_id = extract_plugin_id_from_path(raw_path)
                .or_else(|| (!raw_name.is_empty()).then(|| raw_name.to_owned()));
            if plugin_id.is_none() && raw_display_name.is_empty() && raw_path.is_empty() {
                continue;
            }

            let is_builtin = obj
                .get("isBuiltin")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || is_builtin_plugin_path(raw_path);
            let force_disabled = obj
                .get("forceDisabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let disabled = obj
                .get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let enabled = !disabled && !force_disabled;
            let disabled_reason = obj
                .get("disabledReason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_text(s, MAX_DESC_CHARS));
            let description = obj
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_text(s, MAX_DESC_CHARS))
                .unwrap_or_default();
            let version = obj
                .get("version")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let installed_from = extract_installed_from(obj);
            let is_managed = plugin_id
                .as_deref()
                .is_some_and(crate::browser::tunnel::is_managed_anticode_plugin);
            let display_name = if !raw_display_name.is_empty() {
                raw_display_name.to_owned()
            } else if !raw_name.is_empty() {
                raw_name.to_owned()
            } else {
                plugin_id.clone().unwrap_or_default()
            };

            let norm_path = normalize_plugin_path_key(raw_path);
            let matched_idx = plugins.iter().position(|existing| {
                if let (Some(eid), Some(pid)) =
                    (existing.plugin_id.as_deref(), plugin_id.as_deref())
                    && eid == pid
                {
                    return true;
                }
                !norm_path.is_empty() && normalize_plugin_path_key(&existing.path) == norm_path
            });

            if let Some(idx) = matched_idx {
                let existing = &mut plugins[idx];
                existing.enabled = enabled;
                existing.force_disabled = force_disabled;
                existing.disabled_reason = disabled_reason;
                existing.is_builtin = existing.is_builtin || is_builtin;
                existing.is_managed = existing.is_managed || is_managed;
                if existing.plugin_id.is_none() {
                    existing.plugin_id = plugin_id;
                }
                if existing.version.is_none() && version.is_some() {
                    existing.version = version;
                }
                if installed_from.id.is_some() {
                    existing.installed_from_id = installed_from.id;
                }
                if installed_from.marketplace.is_some() {
                    existing.installed_from_marketplace = installed_from.marketplace;
                }
                if installed_from.version.is_some() {
                    existing.installed_from_version = installed_from.version;
                }
                if existing.description.is_empty() && !description.is_empty() {
                    existing.description = description;
                }
                if existing.path.is_empty() && !raw_path.is_empty() {
                    existing.path = raw_path.to_owned();
                }
                if !raw_display_name.is_empty()
                    && existing.plugin_id.as_deref() == Some(existing.name.as_str())
                {
                    existing.name = raw_display_name.to_owned();
                }
            } else {
                plugins.push(CustomItem {
                    name: display_name,
                    kind: "plugin".to_owned(),
                    path: raw_path.to_owned(),
                    description,
                    enabled,
                    plugin_id,
                    is_builtin,
                    is_symlink: false,
                    is_managed,
                    force_disabled,
                    disabled_reason,
                    version,
                    installed_from_id: installed_from.id,
                    installed_from_marketplace: installed_from.marketplace,
                    installed_from_version: installed_from.version,
                });
            }
        }
    }
    sort_plugin_items(plugins);
}

/// Calls online LS `GetAllPlugins` and merges live plugin state (including builtin plugins)
/// into disk-scanned plugins. Silently degrades on timeout, network error, or unimplemented RPC.
pub async fn merge_live_ls_plugins(
    plugins: &mut Vec<CustomItem>,
    remote: &crate::remote::Remote,
) {
    let rpc_timeout = Duration::from_secs(6);
    let resp = match tokio::time::timeout(
        rpc_timeout,
        remote.unary_with_timeout("GetAllPlugins", json!({}), rpc_timeout),
    )
    .await
    {
        Ok(Ok(val)) => val,
        Ok(Err(err)) => {
            crate::logging::info(&format!(
                "GetAllPlugins failed, falling back to disk plugin inventory: {err:#}"
            ));
            return;
        }
        Err(_) => {
            crate::logging::info(&format!(
                "GetAllPlugins timed out after {}s, falling back to disk plugin inventory",
                rpc_timeout.as_secs()
            ));
            return;
        }
    };
    parse_and_merge_ls_plugins(plugins, &resp);
}

pub(crate) fn list_customizations_from_home(
    home: &Path,
    data_dir_name: &str,
) -> Result<CustomizationInventory> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let gemini = home.join(".gemini");
    let app_dir = gemini.join(&data_dir);
    let config_dir = gemini.join("config");

    let mut mcp_servers = Vec::new();
    let mut seen_mcp = HashSet::new();
    for mcp_path in [
        app_dir.join("mcp_config.json"),
        config_dir.join("mcp_config.json"),
    ] {
        if let Some(raw) = read_small_text(&mcp_path) {
            let source = mcp_path.to_string_lossy().into_owned();
            for item in parse_mcp_config_json(&raw, &source) {
                if seen_mcp.insert(item.name.clone()) {
                    mcp_servers.push(item);
                }
            }
        }
    }
    mcp_servers.sort_by(|a, b| a.name.cmp(&b.name));

    let mut seen_skills = HashSet::new();
    let mut skills = Vec::new();
    for dir in [
        config_dir.join("skills"),
        config_dir.join("global_skills"),
        app_dir.join("skills"),
        app_dir.join("global_skills"),
        gemini.join("skills"),
    ] {
        scan_markdown_items(&dir, "skill", &mut seen_skills, &mut skills);
    }

    let mut seen_rules = HashSet::new();
    let mut rules = Vec::new();
    for dir in [
        config_dir.join("rules"),
        app_dir.join("rules"),
        gemini.join("rules"),
    ] {
        scan_markdown_items(&dir, "rule", &mut seen_rules, &mut rules);
    }
    for (label, rule_file) in [
        ("GEMINI.md", config_dir.join("GEMINI.md")),
        ("AGENTS.md", config_dir.join("AGENTS.md")),
        ("GEMINI.md", gemini.join("GEMINI.md")),
    ] {
        if rule_file.is_file() && seen_rules.insert(dedup_path_key(&rule_file)) {
            let (_, desc) = read_small_text(&rule_file)
                .map(|c| extract_markdown_metadata(&c))
                .unwrap_or((None, String::new()));
            rules.push(CustomItem::basic(
                label.to_owned(),
                "rule".to_owned(),
                rule_file.to_string_lossy().into_owned(),
                desc,
                true,
            ));
        }
    }

    let mut seen_workflows = HashSet::new();
    let mut workflows = Vec::new();
    for dir in [
        config_dir.join("workflows"),
        config_dir.join("global_workflows"),
        app_dir.join("workflows"),
        app_dir.join("global_workflows"),
        gemini.join("workflows"),
    ] {
        scan_markdown_items(&dir, "workflow", &mut seen_workflows, &mut workflows);
    }

    let plugin_configs = read_small_text(&config_dir.join("config.json"))
        .map(|raw| parse_plugin_config_from_config_json(&raw))
        .unwrap_or_default();
    let mut seen_plugins = HashSet::new();
    let mut plugins = Vec::new();
    for dir in [config_dir.join("plugins"), app_dir.join("plugins")] {
        scan_plugins_dir(&dir, &plugin_configs, &mut seen_plugins, &mut plugins);
    }
    sort_plugin_items(&mut plugins);

    Ok(CustomizationInventory {
        mcp_servers,
        skills,
        rules,
        workflows,
        plugins,
    })
}

const REMOTE_CUSTOMIZATIONS_SCRIPT: &str = r##"
DATA_DIR="$1"
if command -v python3 >/dev/null 2>&1; then
  exec python3 - "$DATA_DIR" <<'PYEOF'
import json, os, sys

data_dir = sys.argv[1]
home = os.path.expanduser("~")
gemini = os.path.join(home, ".gemini")
app_dir = os.path.join(gemini, data_dir)
config_dir = os.path.join(gemini, "config")
MAX_BYTES = 4 * 1024 * 1024

def read_text(path):
    try:
        if not os.path.isfile(path) or os.path.getsize(path) > MAX_BYTES:
            return None
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None

def trunc(s, n=180):
    clean = " ".join(s.split())
    return clean[:n] + "..." if len(clean) > n else clean

def extract_md(content):
    name = None
    desc = ""
    lines = content.splitlines()
    idx = 0
    if lines and lines[0].strip() == "---":
        idx = 1
        while idx < len(lines):
            t = lines[idx].strip()
            idx += 1
            if t == "---":
                break
            if t.startswith("name:"):
                v = t[5:].strip().strip("\"'").strip()
                if v:
                    name = v
            elif t.startswith("description:"):
                v = t[12:].strip().strip("\"'").strip()
                if v:
                    desc = trunc(v)
    if not desc:
        for line in lines[idx:]:
            t = line.strip()
            if not t or t.startswith("```"):
                continue
            c = t.lstrip("#").strip()
            if c:
                desc = trunc(c)
                break
    return name, desc

mcp_servers = []
seen_mcp = set()
for mcp_path in [os.path.join(app_dir, "mcp_config.json"), os.path.join(config_dir, "mcp_config.json")]:
    raw = read_text(mcp_path)
    if not raw:
        continue
    try:
        obj = json.loads(raw)
    except Exception:
        continue
    servers = obj.get("mcpServers")
    if not isinstance(servers, dict):
        continue
    for name, entry in sorted(servers.items()):
        if not isinstance(entry, dict) or name in seen_mcp:
            continue
        seen_mcp.add(name)
        cmd = entry.get("command") or entry.get("serverUrl") or entry.get("url") or ""
        raw_args = entry.get("args") if isinstance(entry.get("args"), list) else []
        args = [str(a) for a in raw_args if isinstance(a, (str, int, bool))]
        if isinstance(entry.get("disabled"), bool):
            enabled = not entry["disabled"]
        elif isinstance(entry.get("enabled"), bool):
            enabled = entry["enabled"]
        else:
            enabled = True
        is_remote = "serverUrl" in entry or "url" in entry
        note = "已禁用" if not enabled else ("远程服务" if is_remote else "本地命令")
        mcp_servers.append({
            "name": name,
            "command": str(cmd),
            "args": args,
            "enabled": enabled,
            "sourcePath": mcp_path,
            "statusNote": note,
        })
mcp_servers.sort(key=lambda x: x["name"])

def scan_md(dirs, kind):
    seen = set()
    out = []
    for d in dirs:
        if not os.path.isdir(d):
            continue
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        for fname in names:
            if fname.startswith("."):
                continue
            full = os.path.join(d, fname)
            if os.path.isdir(full) and kind == "skill":
                skill_md = os.path.join(full, "SKILL.md")
                doc = skill_md if os.path.isfile(skill_md) else full
                key = os.path.realpath(doc)
                if key in seen:
                    continue
                seen.add(key)
                txt = read_text(doc) or ""
                fm_name, desc = extract_md(txt)
                enabled = not fname.endswith(".disabled")
                out.append({
                    "name": fm_name or fname[:-9] if fname.endswith(".disabled") else (fm_name or fname),
                    "kind": kind,
                    "path": doc,
                    "description": desc,
                    "enabled": enabled,
                })
            elif os.path.isfile(full):
                low = fname.lower()
                disabled = low.endswith(".disabled")
                base = low[:-9] if disabled else low
                if not (base.endswith(".md") or base.endswith(".txt") or base.endswith(".mdc")):
                    continue
                key = os.path.realpath(full)
                if key in seen:
                    continue
                seen.add(key)
                txt = read_text(full) or ""
                fm_name, desc = extract_md(txt)
                raw_stem = fname[:-9] if disabled else fname
                stem = os.path.splitext(raw_stem)[0]
                out.append({
                    "name": fm_name or stem,
                    "kind": kind,
                    "path": full,
                    "description": desc,
                    "enabled": not disabled,
                })
    return out

skills = scan_md([
    os.path.join(config_dir, "skills"),
    os.path.join(config_dir, "global_skills"),
    os.path.join(app_dir, "skills"),
    os.path.join(app_dir, "global_skills"),
    os.path.join(gemini, "skills"),
], "skill")
rules = scan_md([
    os.path.join(config_dir, "rules"),
    os.path.join(app_dir, "rules"),
    os.path.join(gemini, "rules"),
], "rule")
seen_rule_files = {os.path.realpath(r["path"]) for r in rules}
for label, rule_file in [
    ("GEMINI.md", os.path.join(config_dir, "GEMINI.md")),
    ("AGENTS.md", os.path.join(config_dir, "AGENTS.md")),
    ("GEMINI.md", os.path.join(gemini, "GEMINI.md")),
]:
    if os.path.isfile(rule_file):
        rkey = os.path.realpath(rule_file)
        if rkey not in seen_rule_files:
            seen_rule_files.add(rkey)
            _, desc = extract_md(read_text(rule_file) or "")
            rules.append({"name": label, "kind": "rule", "path": rule_file, "description": desc, "enabled": True})
workflows = scan_md([
    os.path.join(config_dir, "workflows"),
    os.path.join(config_dir, "global_workflows"),
    os.path.join(app_dir, "workflows"),
    os.path.join(app_dir, "global_workflows"),
    os.path.join(gemini, "workflows"),
], "workflow")

plugin_overrides = {}
plugin_installed_from = {}
cfg_raw = read_text(os.path.join(config_dir, "config.json"))
if cfg_raw:
    try:
        cfg_obj = json.loads(cfg_raw)
        cfg_plugins = cfg_obj.get("plugins") if isinstance(cfg_obj, dict) else None
        if isinstance(cfg_plugins, dict):
            for pid, pval in cfg_plugins.items():
                if not isinstance(pval, dict):
                    continue
                if isinstance(pval.get("enabled"), bool):
                    plugin_overrides[pid] = pval["enabled"]
                direct_if = pval.get("installedFrom") if isinstance(pval.get("installedFrom"), dict) else {}
                uc = pval.get("userConfig") if isinstance(pval.get("userConfig"), dict) else {}
                nested_if = uc.get("installedFrom") if isinstance(uc.get("installedFrom"), dict) else {}
                if_id = (direct_if.get("id") if isinstance(direct_if.get("id"), str) and direct_if.get("id").strip() else None) or (nested_if.get("id") if isinstance(nested_if.get("id"), str) and nested_if.get("id").strip() else None)
                if_mkt = (direct_if.get("marketplace") if isinstance(direct_if.get("marketplace"), str) and direct_if.get("marketplace").strip() else None) or (nested_if.get("marketplace") if isinstance(nested_if.get("marketplace"), str) and nested_if.get("marketplace").strip() else None)
                if_ver = (direct_if.get("version") if isinstance(direct_if.get("version"), str) and direct_if.get("version").strip() else None) or (nested_if.get("version") if isinstance(nested_if.get("version"), str) and nested_if.get("version").strip() else None)
                if if_id or if_mkt or if_ver:
                    plugin_installed_from[pid] = (
                        if_id.strip() if if_id else None,
                        if_mkt.strip() if if_mkt else None,
                        if_ver.strip() if if_ver else None,
                    )
    except Exception:
        pass

plugins = []
seen_plugins = set()
for pdir in [os.path.join(config_dir, "plugins"), os.path.join(app_dir, "plugins")]:
    if not os.path.isdir(pdir):
        continue
    try:
        names = sorted(os.listdir(pdir))
    except OSError:
        continue
    for fname in names:
        if fname.startswith("."):
            continue
        full = os.path.join(pdir, fname)
        is_symlink = os.path.islink(full)
        if not os.path.isdir(full):
            continue
        pkey = os.path.realpath(full)
        if pkey in seen_plugins:
            continue
        seen_plugins.add(pkey)
        plugin_id = fname
        is_managed = plugin_id in ("anticode-browser-routing", "anticode-reply-suggestions")
        is_builtin = "/builtin/plugins/" in full.replace("\\", "/").lower()
        dname = fname[:-9] if fname.endswith(".disabled") else fname
        desc = ""
        enabled = not fname.endswith(".disabled")
        version = None
        for mname in ("plugin.json", "package.json", "manifest.json"):
            raw = read_text(os.path.join(full, mname))
            if raw:
                try:
                    mv = json.loads(raw)
                    if isinstance(mv, dict):
                        if isinstance(mv.get("displayName"), str) and mv["displayName"].strip():
                            dname = mv["displayName"].strip()
                        elif isinstance(mv.get("name"), str) and mv["name"].strip():
                            dname = mv["name"].strip()
                        if isinstance(mv.get("description"), str) and mv["description"].strip():
                            desc = trunc(mv["description"].strip())
                        if isinstance(mv.get("version"), str) and mv["version"].strip():
                            version = mv["version"].strip()
                        if isinstance(mv.get("disabled"), bool):
                            enabled = not mv["disabled"]
                        elif isinstance(mv.get("enabled"), bool):
                            enabled = mv["enabled"]
                        break
                except Exception:
                    pass
        if plugin_id in plugin_overrides:
            enabled = plugin_overrides[plugin_id]
        if not desc:
            rtxt = read_text(os.path.join(full, "README.md")) or read_text(os.path.join(full, "SKILL.md")) or ""
            _, desc = extract_md(rtxt)
        pitem = {
            "name": dname,
            "kind": "plugin",
            "path": full,
            "description": desc,
            "enabled": enabled,
            "pluginId": plugin_id,
            "isBuiltin": is_builtin,
            "isSymlink": is_symlink,
            "isManaged": is_managed,
            "forceDisabled": False,
        }
        if version:
            pitem["version"] = version
        if plugin_id in plugin_installed_from:
            if_id, if_mkt, if_ver = plugin_installed_from[plugin_id]
            if if_id:
                pitem["installedFromId"] = if_id
            if if_mkt:
                pitem["installedFromMarketplace"] = if_mkt
            if if_ver:
                pitem["installedFromVersion"] = if_ver
        plugins.append(pitem)

plugins.sort(key=lambda p: (1 if p.get("isBuiltin") else 0, p["name"].lower(), p.get("pluginId") or "", p["name"]))

print(json.dumps({
    "mcpServers": mcp_servers,
    "skills": skills,
    "rules": rules,
    "workflows": workflows,
    "plugins": plugins,
}))
PYEOF
fi
# POSIX fallback when python3 is absent
printf 'AGD_FALLBACK\n'
agd_realpath() {
  _p="$1"
  if command -v realpath >/dev/null 2>&1; then
    _r="$(realpath "$_p" 2>/dev/null)" && [ -n "$_r" ] && { printf '%s' "$_r"; return 0; }
  fi
  if command -v readlink >/dev/null 2>&1; then
    _r="$(readlink -f "$_p" 2>/dev/null)" && [ -n "$_r" ] && { printf '%s' "$_r"; return 0; }
  fi
  if [ -d "$_p" ]; then
    (cd -P -- "$_p" 2>/dev/null && pwd -P) && return 0
  fi
  _d="${_p%/*}"
  _b="${_p##*/}"
  if [ "$_d" != "$_p" ] && [ -d "$_d" ]; then
    _rd="$(cd -P -- "$_d" 2>/dev/null && pwd -P)" && [ -n "$_rd" ] && { printf '%s/%s' "$_rd" "$_b"; return 0; }
  fi
  printf '%s' "$_p"
}
has_b64=0
if command -v base64 >/dev/null 2>&1 && command -v tr >/dev/null 2>&1; then
  has_b64=1
fi
for p in "$HOME/.gemini/$DATA_DIR/mcp_config.json" "$HOME/.gemini/config/mcp_config.json"; do
  if [ -f "$p" ] && [ "$has_b64" -eq 1 ]; then
    printf 'MCP_FILE:%s\n' "$p"
    base64 < "$p" | tr -d '\r\n'
    printf '\n'
  fi
done
if [ -f "$HOME/.gemini/config/config.json" ] && [ "$has_b64" -eq 1 ]; then
  printf 'CONFIG_JSON\n'
  base64 < "$HOME/.gemini/config/config.json" | tr -d '\r\n'
  printf '\n'
fi
for pair in \
  "skill:$HOME/.gemini/config/skills" \
  "skill:$HOME/.gemini/config/global_skills" \
  "skill:$HOME/.gemini/$DATA_DIR/skills" \
  "skill:$HOME/.gemini/$DATA_DIR/global_skills" \
  "skill:$HOME/.gemini/skills" \
  "rule:$HOME/.gemini/config/rules" \
  "rule:$HOME/.gemini/$DATA_DIR/rules" \
  "rule:$HOME/.gemini/rules" \
  "workflow:$HOME/.gemini/config/workflows" \
  "workflow:$HOME/.gemini/config/global_workflows" \
  "workflow:$HOME/.gemini/$DATA_DIR/workflows" \
  "workflow:$HOME/.gemini/$DATA_DIR/global_workflows" \
  "workflow:$HOME/.gemini/workflows" \
  "plugin:$HOME/.gemini/config/plugins" \
  "plugin:$HOME/.gemini/$DATA_DIR/plugins"; do
  kind="${pair%%:*}"
  dir="${pair#*:}"
  if [ -d "$dir" ]; then
    for entry in "$dir"/*; do
      [ -e "$entry" ] || continue
      target="$entry"
      is_link=0
      if [ -L "$entry" ]; then
        is_link=1
      fi
      if [ "$kind" = "skill" ] && [ -d "$entry" ]; then
        if [ -f "$entry/SKILL.md" ]; then
          target="$entry/SKILL.md"
        fi
      elif [ "$kind" = "plugin" ]; then
        [ -d "$entry" ] || continue
      elif [ -f "$entry" ]; then
        case "$entry" in
          *.md|*.txt|*.mdc|*.md.disabled|*.txt.disabled|*.mdc.disabled|*.MD|*.TXT|*.MDC|*.MD.disabled|*.TXT.disabled|*.MDC.disabled) ;;
          *) continue ;;
        esac
      else
        continue
      fi
      rkey="$(agd_realpath "$target")"
      if [ "$kind" = "plugin" ]; then
        printf 'ITEM:%s\t%s\t%s\t%s\n' "$kind" "$target" "$rkey" "$is_link"
        if [ "$has_b64" -eq 1 ]; then
          for mf in "$entry/plugin.json" "$entry/package.json" "$entry/manifest.json"; do
            if [ -f "$mf" ]; then
              printf 'PLUGIN_MANIFEST:%s\n' "$entry"
              base64 < "$mf" | tr -d '\r\n'
              printf '\n'
              break
            fi
          done
        fi
      else
        printf 'ITEM:%s\t%s\t%s\n' "$kind" "$target" "$rkey"
      fi
    done
  fi
done
for rfile in "$HOME/.gemini/config/GEMINI.md" "$HOME/.gemini/config/AGENTS.md" "$HOME/.gemini/GEMINI.md"; do
  if [ -f "$rfile" ]; then
    rkey="$(agd_realpath "$rfile")"
    printf 'ITEM:rule\t%s\t%s\n' "$rfile" "$rkey"
  fi
done
true
"##;

pub async fn list_customizations(
    target: &ResolvedTarget,
    data_dir_name: &str,
) -> Result<CustomizationInventory> {
    let data_dir = validate_data_dir_name(data_dir_name)?;

    match &target.transport {
        TargetTransport::Local => {
            let home = std::env::home_dir().context("Could not find home directory")?;
            tokio::task::spawn_blocking(move || list_customizations_from_home(&home, &data_dir))
                .await
                .context("list_customizations worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                REMOTE_CUSTOMIZATIONS_SCRIPT,
                &[&data_dir],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            if code != 0 {
                bail!("Failed to scan remote customizations: {}", stderr.trim());
            }
            if let Some(fallback) = stdout.strip_prefix("AGD_FALLBACK\n") {
                return Ok(parse_remote_customization_fallback(fallback));
            }
            let inventory: CustomizationInventory = serde_json::from_str(stdout.trim())
                .context("Parsing remote customizations inventory")?;
            Ok(inventory)
        }
    }
}

fn strip_ascii_suffix_ignore_case<'a>(s: &'a str, suffix: &str) -> &'a str {
    if s.len() >= suffix.len()
        && s.is_char_boundary(s.len() - suffix.len())
        && s[s.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
    {
        &s[..s.len() - suffix.len()]
    } else {
        s
    }
}

pub(crate) fn parse_remote_customization_fallback(raw: &str) -> CustomizationInventory {
    let mut inv = CustomizationInventory::default();
    let mut seen_mcp = HashSet::new();
    let mut seen_items = HashSet::new();
    let mut plugin_configs: HashMap<String, PluginConfigEntry> = HashMap::new();
    let mut plugin_manifests: HashMap<String, Value> = HashMap::new();
    let mut lines = raw.lines();

    while let Some(line) = lines.next() {
        if let Some(mcp_path) = line.strip_prefix("MCP_FILE:") {
            if let Some(b64) = lines.next()
                && let Ok(bytes) = STANDARD.decode(b64.trim())
                && let Ok(text) = String::from_utf8(bytes)
            {
                for item in parse_mcp_config_json(&text, mcp_path.trim()) {
                    if seen_mcp.insert(item.name.clone()) {
                        inv.mcp_servers.push(item);
                    }
                }
            }
        } else if line.trim() == "CONFIG_JSON" {
            if let Some(b64) = lines.next()
                && let Ok(bytes) = STANDARD.decode(b64.trim())
                && let Ok(text) = String::from_utf8(bytes)
            {
                plugin_configs = parse_plugin_config_from_config_json(&text);
            }
        } else if let Some(entry_path) = line.strip_prefix("PLUGIN_MANIFEST:") {
            if let Some(b64) = lines.next()
                && let Ok(bytes) = STANDARD.decode(b64.trim())
                && let Ok(text) = String::from_utf8(bytes)
                && let Ok(val) = serde_json::from_str::<Value>(&text)
            {
                plugin_manifests.insert(entry_path.trim().to_owned(), val);
            }
        } else if let Some(rest) = line.strip_prefix("ITEM:")
            && let Some((kind, path_and_rest)) = rest.split_once('\t')
        {
            let mut parts = path_and_rest.split('\t');
            let path = parts.next().unwrap_or("");
            let dedup_key = parts
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or(path);
            let link_flag = parts.next();
            if !seen_items.insert(format!("{kind}\0{dedup_key}")) {
                continue;
            }
            let file_name = path.rsplit('/').next().unwrap_or(path);
            let effective_name = if kind == "skill" && file_name == "SKILL.md" {
                path.rsplit('/').nth(1).unwrap_or(file_name)
            } else {
                file_name
            };
            let enabled = !effective_name.to_ascii_lowercase().ends_with(".disabled");
            let clean_name = if matches!(effective_name, "GEMINI.md" | "AGENTS.md") {
                effective_name.to_owned()
            } else {
                let without_disabled = strip_ascii_suffix_ignore_case(effective_name, ".disabled");
                let without_md = strip_ascii_suffix_ignore_case(without_disabled, ".md");
                let without_txt = strip_ascii_suffix_ignore_case(without_md, ".txt");
                strip_ascii_suffix_ignore_case(without_txt, ".mdc").to_owned()
            };
            let item = if kind == "plugin" {
                let plugin_id = file_name.to_owned();
                let is_managed = crate::browser::tunnel::is_managed_anticode_plugin(&plugin_id);
                CustomItem {
                    name: strip_ascii_suffix_ignore_case(file_name, ".disabled").to_owned(),
                    kind: kind.to_owned(),
                    path: path.to_owned(),
                    description: String::new(),
                    enabled,
                    plugin_id: Some(plugin_id),
                    is_builtin: is_builtin_plugin_path(path),
                    is_symlink: link_flag == Some("1"),
                    is_managed,
                    force_disabled: false,
                    disabled_reason: None,
                    version: None,
                    installed_from_id: None,
                    installed_from_marketplace: None,
                    installed_from_version: None,
                }
            } else {
                CustomItem::basic(
                    clean_name,
                    kind.to_owned(),
                    path.to_owned(),
                    String::new(),
                    enabled,
                )
            };
            match kind {
                "skill" => inv.skills.push(item),
                "rule" => inv.rules.push(item),
                "workflow" => inv.workflows.push(item),
                "plugin" => inv.plugins.push(item),
                _ => {}
            }
        }
    }
    for plugin in &mut inv.plugins {
        if let Some(manifest) = plugin_manifests.get(&plugin.path) {
            apply_plugin_manifest_json(
                manifest,
                &mut plugin.name,
                &mut plugin.description,
                &mut plugin.enabled,
                &mut plugin.version,
            );
        }
        if let Some(pid) = plugin.plugin_id.as_deref()
            && let Some(cfg) = plugin_configs.get(pid)
        {
            if let Some(cfg_enabled) = cfg.enabled {
                plugin.enabled = cfg_enabled;
            }
            if cfg.installed_from.id.is_some() {
                plugin.installed_from_id = cfg.installed_from.id.clone();
            }
            if cfg.installed_from.marketplace.is_some() {
                plugin.installed_from_marketplace = cfg.installed_from.marketplace.clone();
            }
            if cfg.installed_from.version.is_some() {
                plugin.installed_from_version = cfg.installed_from.version.clone();
            }
        }
    }
    sort_plugin_items(&mut inv.plugins);
    inv.mcp_servers.sort_by(|a, b| a.name.cmp(&b.name));
    inv
}

async fn write_atomic_local(path: &Path, content: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", Uuid::new_v4()));
    if let Err(err) = async {
        fs::write(&tmp, content.as_bytes()).await?;
        fs::rename(&tmp, path).await?;
        Ok::<(), anyhow::Error>(())
    }
    .await
    {
        let _ = fs::remove_file(&tmp).await;
        return Err(err);
    }
    Ok(())
}

pub(crate) async fn toggle_mcp_server_in_home(
    home: &Path,
    data_dir_name: &str,
    name: &str,
    enabled: bool,
) -> Result<()> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let server_name = name.trim();
    ensure!(
        !server_name.is_empty() && !server_name.chars().any(char::is_control),
        "Invalid MCP server name."
    );

    let candidates = [
        home.join(".gemini").join(&data_dir).join("mcp_config.json"),
        home.join(".gemini").join("config").join("mcp_config.json"),
    ];
    for candidate in candidates {
        if !fs::try_exists(&candidate).await.unwrap_or(false) {
            continue;
        }
        let raw = fs::read_to_string(&candidate)
            .await
            .with_context(|| format!("Reading {}", candidate.display()))?;
        if let Some(updated) = toggle_mcp_server_in_json(&raw, server_name, enabled)? {
            write_atomic_local(&candidate, &updated).await?;
            return Ok(());
        }
    }
    bail!("MCP server '{server_name}' was not found in mcp_config.json.")
}

pub async fn toggle_mcp_server(
    target: &ResolvedTarget,
    data_dir_name: &str,
    name: &str,
    enabled: bool,
) -> Result<()> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let server_name = name.trim();
    ensure!(
        !server_name.is_empty() && !server_name.chars().any(char::is_control),
        "Invalid MCP server name."
    );

    match &target.transport {
        TargetTransport::Local => {
            let home = std::env::home_dir().context("Could not find home directory")?;
            toggle_mcp_server_in_home(&home, &data_dir, server_name, enabled).await
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let rel_paths = [
                format!(".gemini/{data_dir}/mcp_config.json"),
                ".gemini/config/mcp_config.json".to_owned(),
            ];
            let read_script = r#"
target="$HOME/$1"
if [ ! -f "$target" ]; then exit 3; fi
base64 < "$target"
"#;
            let write_script = r#"
target="$HOME/$1"
dir="$(dirname -- "$target")"
mkdir -p -- "$dir"
tmp="${target}.agd-tmp-$$"
if base64 -d > "$tmp" && mv -f -- "$tmp" "$target"; then
  exit 0
fi
rm -f -- "$tmp"
exit 1
"#;
            for rel in &rel_paths {
                let (rc, b64_out, _) =
                    run_remote_shell(&target.transport, read_script, &[rel], None, DIAG_TIMEOUT)
                        .await?;
                if rc == 3 {
                    continue;
                }
                if rc != 0 {
                    continue;
                }
                let compact: String = b64_out.chars().filter(|c| !c.is_whitespace()).collect();
                let bytes = STANDARD
                    .decode(&compact)
                    .context("Decoding remote mcp_config.json")?;
                let raw = String::from_utf8(bytes).context("Invalid UTF-8 in mcp_config.json")?;
                if let Some(updated) = toggle_mcp_server_in_json(&raw, server_name, enabled)? {
                    let encoded = STANDARD.encode(updated.as_bytes());
                    let (wrc, _, werr) = run_remote_shell(
                        &target.transport,
                        write_script,
                        &[rel],
                        Some(encoded.as_bytes()),
                        DIAG_TIMEOUT,
                    )
                    .await?;
                    if wrc != 0 {
                        bail!("Failed updating remote mcp_config.json: {}", werr.trim());
                    }
                    return Ok(());
                }
            }
            bail!("MCP server '{server_name}' was not found in remote mcp_config.json.")
        }
    }
}

async fn write_atomic_local_private(path: &Path, content: &str) -> Result<()> {
    use tokio::io::AsyncWriteExt;

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", Uuid::new_v4()));
    let write_res: Result<()> = async {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp)
            .await
            .with_context(|| format!("Creating temporary file {}", tmp.display()))?;
        file.write_all(content.as_bytes()).await?;
        file.flush().await?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)).await?;
        }
        fs::rename(&tmp, path).await?;
        Ok(())
    }
    .await;
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp).await;
        return Err(err);
    }
    Ok(())
}

/// Losslessly sets `plugins.<plugin_id>.enabled` inside `~/.gemini/config/config.json`.
/// Preserves all top-level sibling keys and all existing fields on `plugins.<plugin_id>`.
/// Refuses to overwrite malformed JSON or non-object roots/`plugins` fields.
pub fn set_plugin_enabled_in_config_json(
    raw_json: &str,
    plugin_id: &str,
    enabled: bool,
) -> Result<String> {
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    let mut root: Value = if raw_json.trim().is_empty() {
        json!({ "plugins": {} })
    } else {
        serde_json::from_str(raw_json).context("Invalid JSON in ~/.gemini/config/config.json")?
    };
    let root_obj = root
        .as_object_mut()
        .context("Root of ~/.gemini/config/config.json must be a JSON object.")?;
    let plugins = match root_obj.get_mut("plugins") {
        Some(Value::Object(map)) => map,
        Some(_) => bail!("Field 'plugins' in ~/.gemini/config/config.json must be a JSON object."),
        None => {
            root_obj.insert("plugins".to_owned(), Value::Object(Map::new()));
            root_obj
                .get_mut("plugins")
                .and_then(Value::as_object_mut)
                .expect("inserted plugins object")
        }
    };

    match plugins.get_mut(&plugin_id) {
        Some(Value::Object(entry)) => {
            entry.insert("enabled".to_owned(), Value::Bool(enabled));
        }
        Some(Value::Null) | None => {
            plugins.insert(plugin_id, json!({ "enabled": enabled }));
        }
        Some(_) => {
            bail!(
                "Plugin entry '{plugin_id}' in ~/.gemini/config/config.json must be a JSON object."
            );
        }
    }

    let mut formatted = serde_json::to_string_pretty(&root)?;
    formatted.push('\n');
    Ok(formatted)
}

/// Losslessly removes `plugins.<plugin_id>` from `~/.gemini/config/config.json`.
/// Returns `Ok(None)` when the file is empty or does not contain the entry.
/// Refuses to overwrite malformed JSON or non-object roots/`plugins` fields.
pub fn remove_plugin_from_config_json(raw_json: &str, plugin_id: &str) -> Result<Option<String>> {
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    if raw_json.trim().is_empty() {
        return Ok(None);
    }
    let mut root: Value =
        serde_json::from_str(raw_json).context("Invalid JSON in ~/.gemini/config/config.json")?;
    let root_obj = root
        .as_object_mut()
        .context("Root of ~/.gemini/config/config.json must be a JSON object.")?;
    let plugins = match root_obj.get_mut("plugins") {
        None => return Ok(None),
        Some(Value::Object(map)) => map,
        Some(_) => bail!("Field 'plugins' in ~/.gemini/config/config.json must be a JSON object."),
    };
    if plugins.remove(&plugin_id).is_none() {
        return Ok(None);
    }
    let mut formatted = serde_json::to_string_pretty(&root)?;
    formatted.push('\n');
    Ok(Some(formatted))
}

const REMOTE_READ_GEMINI_CONFIG_SCRIPT: &str = r#"
target="$HOME/.gemini/config/config.json"
if [ ! -e "$target" ] && [ ! -L "$target" ]; then exit 3; fi
if [ ! -f "$target" ]; then
  echo "Remote ~/.gemini/config/config.json is not a regular file." >&2
  exit 4
fi
base64 < "$target"
"#;

const REMOTE_WRITE_GEMINI_CONFIG_SCRIPT: &str = r#"
umask 077
target="$HOME/.gemini/config/config.json"
dir="$(dirname -- "$target")"
mkdir -p -- "$dir"
tmp="${target}.agd-tmp-$$"
if base64 -d > "$tmp" && chmod 600 "$tmp" && mv -f -- "$tmp" "$target"; then
  exit 0
fi
rm -f -- "$tmp"
exit 1
"#;

async fn read_remote_gemini_config_json(transport: &TargetTransport) -> Result<Option<String>> {
    let (rc, b64_out, stderr) = run_remote_shell(
        transport,
        REMOTE_READ_GEMINI_CONFIG_SCRIPT,
        &[],
        None,
        DIAG_TIMEOUT,
    )
    .await?;
    if rc == 3 {
        return Ok(None);
    }
    if rc != 0 {
        bail!(
            "Failed reading remote ~/.gemini/config/config.json: {}",
            stderr.trim()
        );
    }
    let compact: String = b64_out.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = STANDARD
        .decode(&compact)
        .context("Decoding remote ~/.gemini/config/config.json")?;
    let raw = String::from_utf8(bytes).context("Invalid UTF-8 in ~/.gemini/config/config.json")?;
    Ok(Some(raw))
}

async fn write_remote_gemini_config_json(
    transport: &TargetTransport,
    content: &str,
) -> Result<()> {
    let encoded = STANDARD.encode(content.as_bytes());
    let (wrc, _, werr) = run_remote_shell(
        transport,
        REMOTE_WRITE_GEMINI_CONFIG_SCRIPT,
        &[],
        Some(encoded.as_bytes()),
        DIAG_TIMEOUT,
    )
    .await?;
    if wrc != 0 {
        bail!(
            "Failed updating remote ~/.gemini/config/config.json: {}",
            werr.trim()
        );
    }
    Ok(())
}

async fn best_effort_refresh_mcp_servers(remote: Option<&crate::remote::Remote>) -> bool {
    let Some(remote) = remote else {
        return false;
    };
    let rpc_timeout = Duration::from_secs(4);
    match tokio::time::timeout(
        rpc_timeout,
        remote.unary_with_timeout("RefreshMcpServers", json!({}), rpc_timeout),
    )
    .await
    {
        Ok(Ok(_)) => true,
        Ok(Err(err)) => {
            crate::logging::info(&format!(
                "RefreshMcpServers after LS plugin mutation failed (non-fatal): {err:#}"
            ));
            false
        }
        Err(_) => {
            crate::logging::info(
                "RefreshMcpServers after LS plugin mutation timed out (non-fatal)",
            );
            false
        }
    }
}

pub(crate) async fn toggle_ls_plugin_in_home(
    home: &Path,
    plugin_id: &str,
    enabled: bool,
) -> Result<()> {
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    let config_path = home.join(".gemini").join("config").join("config.json");
    let raw = match fs::read_to_string(&config_path).await {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => {
            return Err(err).with_context(|| format!("Reading {}", config_path.display()));
        }
    };
    let updated = set_plugin_enabled_in_config_json(&raw, &plugin_id, enabled)?;
    write_atomic_local_private(&config_path, &updated).await?;
    Ok(())
}

pub async fn toggle_ls_plugin(
    target: &ResolvedTarget,
    plugin_id: &str,
    enabled: bool,
    remote: Option<&crate::remote::Remote>,
) -> Result<LsPluginActionResult> {
    let plugin_id = validate_ls_plugin_id(plugin_id)?;

    match &target.transport {
        TargetTransport::Local => {
            let home = std::env::home_dir().context("Could not find home directory")?;
            toggle_ls_plugin_in_home(&home, &plugin_id, enabled).await?;
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let raw = read_remote_gemini_config_json(&target.transport)
                .await?
                .unwrap_or_default();
            let updated = set_plugin_enabled_in_config_json(&raw, &plugin_id, enabled)?;
            write_remote_gemini_config_json(&target.transport, &updated).await?;
        }
    }

    let refreshed_mcp = best_effort_refresh_mcp_servers(remote).await;
    Ok(LsPluginActionResult {
        plugin_id,
        used_ls_rpc: false,
        refreshed_mcp,
        removed_symlink: false,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PluginRootKind {
    ConfigPlugins,
    AppPlugins,
}

impl PluginRootKind {
    fn as_remote_tag(self) -> &'static str {
        match self {
            Self::ConfigPlugins => "config",
            Self::AppPlugins => "app",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum DeletePluginRpcOutcome {
    Success,
    Rejected(String),
    Fallback(String),
}

fn is_plugin_policy_or_builtin_rejection(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("builtin")
        || lower.contains("built-in")
        || lower.contains("policy")
        || lower.contains("force disabled")
        || lower.contains("protected")
        || lower.contains("managed")
        || lower.contains("cannot delete")
        || lower.contains("cannot uninstall")
        || lower.contains("not allowed")
        || lower.contains("permission denied")
        || lower.contains("forbidden")
        || msg.contains("内置")
        || msg.contains("策略")
}

fn classify_delete_plugin_response(resp: &Value) -> DeletePluginRpcOutcome {
    if resp.get("success").and_then(Value::as_bool) == Some(false) {
        let msg = resp
            .get("error")
            .or_else(|| resp.get("message"))
            .or_else(|| resp.get("errorMessage"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("LS DeletePlugin returned success=false");
        if is_plugin_policy_or_builtin_rejection(msg) {
            return DeletePluginRpcOutcome::Rejected(msg.to_owned());
        }
        if is_rpc_unimplemented_message(msg) {
            return DeletePluginRpcOutcome::Fallback(msg.to_owned());
        }
        return DeletePluginRpcOutcome::Rejected(msg.to_owned());
    }
    DeletePluginRpcOutcome::Success
}

fn validate_requested_plugin_path_syntax(raw_path: &str, plugin_id: &str) -> Result<String> {
    let trimmed = raw_path.trim();
    ensure!(
        !trimmed.is_empty() && !trimmed.contains('\0'),
        "Invalid plugin path."
    );
    ensure!(
        !is_builtin_plugin_path(trimmed),
        "LS 内置插件不可卸载，仅支持停用。"
    );
    let normalized = trimmed.replace('\\', "/");
    ensure!(
        !normalized.split('/').any(|seg| seg == ".."),
        "插件路径不允许包含 '..' 路径穿越。"
    );
    let last_seg = extract_plugin_id_from_path(trimmed)
        .ok_or_else(|| anyhow::anyhow!("无法解析插件路径目录名。"))?;
    ensure!(
        last_seg == plugin_id,
        "插件路径 '{trimmed}' 与插件 ID '{plugin_id}' 不匹配。"
    );
    Ok(trimmed.to_owned())
}

fn verify_plugin_parent_confined(home: &Path, parent_dir: &Path) -> Result<PathBuf> {
    let gemini_canon = std::fs::canonicalize(home.join(".gemini"))
        .context("无法解析 ~/.gemini 目录，拒绝卸载。")?;
    let parent_canon = std::fs::canonicalize(parent_dir)
        .with_context(|| format!("无法解析插件目录 {}", parent_dir.display()))?;
    ensure!(
        parent_canon.starts_with(&gemini_canon) && parent_canon != gemini_canon,
        "插件父目录不在 ~/.gemini 安全边界内，拒绝卸载。"
    );
    Ok(parent_canon)
}

fn resolve_local_uninstall_target(
    home: &Path,
    data_dir: &str,
    plugin_id: &str,
    requested_path: Option<&str>,
) -> Result<(PluginRootKind, PathBuf, PathBuf, bool)> {
    let config_plugins_dir = home.join(".gemini").join("config").join("plugins");
    let app_plugins_dir = home.join(".gemini").join(data_dir).join("plugins");
    let config_canon = verify_plugin_parent_confined(home, &config_plugins_dir).ok();
    let app_canon = verify_plugin_parent_confined(home, &app_plugins_dir).ok();

    let (root_kind, parent_dir, entry_path) = if let Some(req) = requested_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let valid_req = validate_requested_plugin_path_syntax(req, plugin_id)?;
        let req_pb = if let Some(rest) = valid_req.strip_prefix("~/") {
            home.join(rest)
        } else {
            PathBuf::from(&valid_req)
        };
        let req_parent = req_pb
            .parent()
            .ok_or_else(|| anyhow::anyhow!("插件路径缺少父目录，拒绝卸载。"))?;
        let req_name = req_pb
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| anyhow::anyhow!("插件路径目录名无效，拒绝卸载。"))?;
        ensure!(
            req_name == plugin_id,
            "插件路径目录名与 pluginId 不一致，拒绝卸载。"
        );
        let req_parent_canon = std::fs::canonicalize(req_parent).with_context(|| {
            format!(
                "插件路径 '{}' 不在允许的用户插件目录中。",
                req_pb.display()
            )
        })?;
        if config_canon.as_ref() == Some(&req_parent_canon) {
            (
                PluginRootKind::ConfigPlugins,
                config_plugins_dir.clone(),
                config_plugins_dir.join(plugin_id),
            )
        } else if app_canon.as_ref() == Some(&req_parent_canon) {
            (
                PluginRootKind::AppPlugins,
                app_plugins_dir.clone(),
                app_plugins_dir.join(plugin_id),
            )
        } else {
            bail!(
                "仅允许卸载位于 ~/.gemini/config/plugins 或 ~/.gemini/{data_dir}/plugins 下的用户插件。"
            );
        }
    } else {
        let cfg_entry = config_plugins_dir.join(plugin_id);
        let app_entry = app_plugins_dir.join(plugin_id);
        if config_canon.is_some() && std::fs::symlink_metadata(&cfg_entry).is_ok() {
            (
                PluginRootKind::ConfigPlugins,
                config_plugins_dir.clone(),
                cfg_entry,
            )
        } else if app_canon.is_some() && std::fs::symlink_metadata(&app_entry).is_ok() {
            (
                PluginRootKind::AppPlugins,
                app_plugins_dir.clone(),
                app_entry,
            )
        } else {
            bail!("未找到可卸载的用户插件 '{plugin_id}'（内置插件不可卸载）。");
        }
    };

    let lmeta = std::fs::symlink_metadata(&entry_path).with_context(|| {
        format!("未找到可卸载的用户插件 '{plugin_id}'（内置插件不可卸载）。")
    })?;
    let is_symlink = lmeta.file_type().is_symlink();
    ensure!(
        is_symlink || lmeta.is_dir(),
        "目标条目 '{}' 不是插件目录或软链接，拒绝卸载。",
        entry_path.display()
    );
    verify_plugin_parent_confined(home, &parent_dir)?;
    Ok((root_kind, parent_dir, entry_path, is_symlink))
}

async fn unlink_symlink_only(path: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        match fs::remove_file(path).await {
            Ok(()) => Ok(()),
            Err(file_err) => fs::remove_dir(path)
                .await
                .map_err(|_| anyhow::Error::from(file_err)),
        }
    }
    #[cfg(not(windows))]
    {
        fs::remove_file(path)
            .await
            .with_context(|| format!("Removing plugin symlink {}", path.display()))
    }
}

async fn remove_plugin_entry_from_local_config(home: &Path, plugin_id: &str) -> Result<()> {
    let config_path = home.join(".gemini").join("config").join("config.json");
    match fs::read_to_string(&config_path).await {
        Ok(raw) => {
            if let Some(cleaned) = remove_plugin_from_config_json(&raw, plugin_id)? {
                write_atomic_local_private(&config_path, &cleaned).await?;
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err).with_context(|| format!("Reading {}", config_path.display())),
    }
}

async fn remove_plugin_entry_from_remote_config(
    transport: &TargetTransport,
    plugin_id: &str,
) -> Result<()> {
    if let Some(raw) = read_remote_gemini_config_json(transport).await?
        && let Some(cleaned) = remove_plugin_from_config_json(&raw, plugin_id)?
    {
        write_remote_gemini_config_json(transport, &cleaned).await?;
    }
    Ok(())
}

async fn try_delete_plugin_via_ls_rpc(
    remote: &crate::remote::Remote,
    plugin_id: &str,
) -> DeletePluginRpcOutcome {
    let rpc_timeout = Duration::from_secs(10);
    match tokio::time::timeout(
        rpc_timeout,
        remote.unary_with_timeout(
            "DeletePlugin",
            json!({ "pluginId": plugin_id }),
            rpc_timeout,
        ),
    )
    .await
    {
        Ok(Ok(resp)) => classify_delete_plugin_response(&resp),
        Ok(Err(err)) => {
            let msg = format!("{err:#}");
            if is_plugin_policy_or_builtin_rejection(&msg) {
                DeletePluginRpcOutcome::Rejected(msg)
            } else {
                DeletePluginRpcOutcome::Fallback(msg)
            }
        }
        Err(_) => DeletePluginRpcOutcome::Fallback(format!(
            "DeletePlugin timed out after {}s",
            rpc_timeout.as_secs()
        )),
    }
}

const REMOTE_INSPECT_PLUGIN_SCRIPT: &str = r#"
data_dir="$1"
plugin_id="$2"
req_path="$3"

resolve_dir_real() {
  if [ -d "$1" ]; then
    (cd -P -- "$1" 2>/dev/null && pwd -P) && return 0
  fi
  return 1
}

gemini_real="$(resolve_dir_real "$HOME/.gemini")" || {
  printf 'ERR:NOT_FOUND\n'
  exit 0
}
cfg_dir="$HOME/.gemini/config/plugins"
app_dir="$HOME/.gemini/$data_dir/plugins"
cfg_real="$(resolve_dir_real "$cfg_dir" || true)"
app_real="$(resolve_dir_real "$app_dir" || true)"

is_under_gemini() {
  case "$1" in
    "$gemini_real"/*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ -n "$cfg_real" ] && ! is_under_gemini "$cfg_real"; then
  cfg_real=""
fi
if [ -n "$app_real" ] && ! is_under_gemini "$app_real"; then
  app_real=""
fi

root_kind=""
entry=""

if [ -n "$req_path" ]; then
  case "$req_path" in
    "~/"*) req_expanded="$HOME/${req_path#\~/}" ;;
    *) req_expanded="$req_path" ;;
  esac
  while [ "${req_expanded%/}" != "$req_expanded" ] && [ "$req_expanded" != "/" ]; do
    req_expanded="${req_expanded%/}"
  done
  req_base="${req_expanded##*/}"
  req_parent="${req_expanded%/*}"
  if [ "$req_base" != "$plugin_id" ] || [ -z "$req_parent" ] || [ "$req_parent" = "$req_expanded" ]; then
    printf 'ERR:OUTSIDE_ALLOWED\n'
    exit 0
  fi
  req_parent_real="$(resolve_dir_real "$req_parent" || true)"
  if [ -n "$cfg_real" ] && [ "$req_parent_real" = "$cfg_real" ]; then
    root_kind="config"
    entry="$cfg_dir/$plugin_id"
  elif [ -n "$app_real" ] && [ "$req_parent_real" = "$app_real" ]; then
    root_kind="app"
    entry="$app_dir/$plugin_id"
  else
    printf 'ERR:OUTSIDE_ALLOWED\n'
    exit 0
  fi
else
  if [ -n "$cfg_real" ] && { [ -L "$cfg_dir/$plugin_id" ] || [ -e "$cfg_dir/$plugin_id" ]; }; then
    root_kind="config"
    entry="$cfg_dir/$plugin_id"
  elif [ -n "$app_real" ] && { [ -L "$app_dir/$plugin_id" ] || [ -e "$app_dir/$plugin_id" ]; }; then
    root_kind="app"
    entry="$app_dir/$plugin_id"
  else
    printf 'ERR:NOT_FOUND\n'
    exit 0
  fi
fi

if [ -L "$entry" ]; then
  printf 'OK:%s\tSYMLINK\t%s\n' "$root_kind" "$entry"
elif [ -d "$entry" ]; then
  printf 'OK:%s\tDIR\t%s\n' "$root_kind" "$entry"
elif [ -e "$entry" ]; then
  printf 'ERR:NOT_DIR\n'
else
  printf 'ERR:NOT_FOUND\n'
fi
"#;

const REMOTE_REMOVE_PLUGIN_SCRIPT: &str = r#"
mode="$1"
data_dir="$2"
plugin_id="$3"
root_kind="$4"

resolve_dir_real() {
  if [ -d "$1" ]; then
    (cd -P -- "$1" 2>/dev/null && pwd -P) && return 0
  fi
  return 1
}

gemini_real="$(resolve_dir_real "$HOME/.gemini")" || {
  echo "Remote ~/.gemini directory not found." >&2
  exit 4
}
if [ "$root_kind" = "config" ]; then
  parent="$HOME/.gemini/config/plugins"
elif [ "$root_kind" = "app" ]; then
  parent="$HOME/.gemini/$data_dir/plugins"
else
  echo "Invalid plugin root kind." >&2
  exit 4
fi
parent_real="$(resolve_dir_real "$parent")" || {
  if [ "$mode" = "exists" ]; then
    printf 'GONE\n'
    exit 0
  fi
  echo "Remote plugin parent directory not found." >&2
  exit 4
}
case "$parent_real" in
  "$gemini_real"/*) ;;
  *)
    echo "Plugin parent directory escapes ~/.gemini boundary." >&2
    exit 4
    ;;
esac

entry="$parent/$plugin_id"

if [ "$mode" = "exists" ]; then
  if [ -L "$entry" ] || [ -e "$entry" ]; then
    printf 'EXISTS\n'
  else
    printf 'GONE\n'
  fi
  exit 0
elif [ "$mode" = "unlink" ]; then
  if [ ! -L "$entry" ]; then
    echo "Refusing unlink: target is not a symlink." >&2
    exit 5
  fi
  rm -f -- "$entry"
  exit 0
elif [ "$mode" = "rmdir" ]; then
  if [ -L "$entry" ]; then
    echo "Refusing recursive delete on a symlink." >&2
    exit 5
  fi
  if [ ! -d "$entry" ]; then
    echo "Target plugin directory does not exist." >&2
    exit 3
  fi
  rm -rf -- "$entry"
  exit 0
else
  echo "Unsupported plugin removal mode." >&2
  exit 4
fi
"#;

pub(crate) async fn uninstall_ls_plugin_in_home(
    home: &Path,
    data_dir_name: &str,
    plugin_id: &str,
    requested_path: Option<&str>,
    remote: Option<&crate::remote::Remote>,
) -> Result<LsPluginActionResult> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    ensure!(
        !crate::browser::tunnel::is_managed_anticode_plugin(&plugin_id),
        "AntiCode 宿主托管插件 '{plugin_id}' 不可手动卸载。"
    );
    if let Some(req) = requested_path.map(str::trim).filter(|s| !s.is_empty()) {
        validate_requested_plugin_path_syntax(req, &plugin_id)?;
    }

    let (root_kind, parent_dir, entry_path, is_symlink) =
        resolve_local_uninstall_target(home, &data_dir, &plugin_id, requested_path)?;

    let mut used_ls_rpc = false;
    let mut removed_symlink = false;

    if is_symlink {
        unlink_symlink_only(&entry_path).await?;
        removed_symlink = true;
    } else {
        if root_kind == PluginRootKind::ConfigPlugins
            && let Some(active_remote) = remote
        {
            match try_delete_plugin_via_ls_rpc(active_remote, &plugin_id).await {
                DeletePluginRpcOutcome::Success => {
                    if fs::symlink_metadata(&entry_path).await.is_err() {
                        used_ls_rpc = true;
                    } else {
                        crate::logging::info(&format!(
                            "DeletePlugin RPC succeeded for '{plugin_id}' but directory still exists; falling back to local removal"
                        ));
                    }
                }
                DeletePluginRpcOutcome::Rejected(msg) => {
                    bail!("卸载插件 '{plugin_id}' 被拒绝：{msg}");
                }
                DeletePluginRpcOutcome::Fallback(msg) => {
                    crate::logging::info(&format!(
                        "DeletePlugin RPC unavailable/failed for '{plugin_id}', falling back to controlled local removal: {msg}"
                    ));
                }
            }
        }

        if !used_ls_rpc {
            verify_plugin_parent_confined(home, &parent_dir)?;
            let current_meta = fs::symlink_metadata(&entry_path).await.with_context(|| {
                format!("Inspecting plugin directory {}", entry_path.display())
            })?;
            if current_meta.file_type().is_symlink() {
                unlink_symlink_only(&entry_path).await?;
                removed_symlink = true;
            } else {
                ensure!(
                    current_meta.is_dir(),
                    "目标条目 '{}' 不是插件目录，拒绝卸载。",
                    entry_path.display()
                );
                fs::remove_dir_all(&entry_path).await.with_context(|| {
                    format!("Removing plugin directory {}", entry_path.display())
                })?;
            }
        }
    }

    remove_plugin_entry_from_local_config(home, &plugin_id).await?;
    let refreshed_mcp = best_effort_refresh_mcp_servers(remote).await;

    Ok(LsPluginActionResult {
        plugin_id,
        used_ls_rpc,
        refreshed_mcp,
        removed_symlink,
    })
}

pub async fn uninstall_ls_plugin(
    target: &ResolvedTarget,
    data_dir_name: &str,
    plugin_id: &str,
    requested_path: Option<&str>,
    remote: Option<&crate::remote::Remote>,
) -> Result<LsPluginActionResult> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    ensure!(
        !crate::browser::tunnel::is_managed_anticode_plugin(&plugin_id),
        "AntiCode 宿主托管插件 '{plugin_id}' 不可手动卸载。"
    );
    let clean_req_path = match requested_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(req) => Some(validate_requested_plugin_path_syntax(req, &plugin_id)?),
        None => None,
    };

    match &target.transport {
        TargetTransport::Local => {
            let home = std::env::home_dir().context("Could not find home directory")?;
            uninstall_ls_plugin_in_home(
                &home,
                &data_dir,
                &plugin_id,
                clean_req_path.as_deref(),
                remote,
            )
            .await
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let req_arg = clean_req_path.as_deref().unwrap_or("");
            let (rc, stdout, stderr) = run_remote_shell(
                &target.transport,
                REMOTE_INSPECT_PLUGIN_SCRIPT,
                &[&data_dir, &plugin_id, req_arg],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            if rc != 0 {
                bail!("检查远端插件目录失败：{}", stderr.trim());
            }
            let line = stdout.lines().next().unwrap_or("").trim();
            if line == "ERR:OUTSIDE_ALLOWED" {
                bail!(
                    "仅允许卸载位于 ~/.gemini/config/plugins 或 ~/.gemini/{data_dir}/plugins 下的用户插件。"
                );
            }
            if line == "ERR:NOT_FOUND" {
                bail!("未找到可卸载的用户插件 '{plugin_id}'（内置插件不可卸载）。");
            }
            if line == "ERR:NOT_DIR" {
                bail!("远端目标条目 '{plugin_id}' 不是插件目录或软链接，拒绝卸载。");
            }
            let Some(ok_rest) = line.strip_prefix("OK:") else {
                bail!("远端插件目录探测返回异常：{line}");
            };
            let mut parts = ok_rest.split('\t');
            let root_kind = match parts.next() {
                Some("config") => PluginRootKind::ConfigPlugins,
                Some("app") => PluginRootKind::AppPlugins,
                _ => bail!("远端插件根目录识别异常：{line}"),
            };
            let entry_kind = parts.next().unwrap_or("");
            let is_symlink = match entry_kind {
                "SYMLINK" => true,
                "DIR" => false,
                _ => bail!("远端插件类型识别异常：{line}"),
            };

            let mut used_ls_rpc = false;
            let mut removed_symlink = false;

            if is_symlink {
                let (urc, _, uerr) = run_remote_shell(
                    &target.transport,
                    REMOTE_REMOVE_PLUGIN_SCRIPT,
                    &["unlink", &data_dir, &plugin_id, root_kind.as_remote_tag()],
                    None,
                    DIAG_TIMEOUT,
                )
                .await?;
                if urc != 0 {
                    bail!("解除远端插件软链接失败：{}", uerr.trim());
                }
                removed_symlink = true;
            } else {
                if root_kind == PluginRootKind::ConfigPlugins
                    && let Some(active_remote) = remote
                {
                    match try_delete_plugin_via_ls_rpc(active_remote, &plugin_id).await {
                        DeletePluginRpcOutcome::Success => {
                            let (erc, eout, _) = run_remote_shell(
                                &target.transport,
                                REMOTE_REMOVE_PLUGIN_SCRIPT,
                                &["exists", &data_dir, &plugin_id, root_kind.as_remote_tag()],
                                None,
                                DIAG_TIMEOUT,
                            )
                            .await?;
                            if erc == 0 && eout.trim() == "GONE" {
                                used_ls_rpc = true;
                            } else {
                                crate::logging::info(&format!(
                                    "Remote DeletePlugin RPC succeeded for '{plugin_id}' but entry still exists; falling back to remote removal"
                                ));
                            }
                        }
                        DeletePluginRpcOutcome::Rejected(msg) => {
                            bail!("卸载远端插件 '{plugin_id}' 被拒绝：{msg}");
                        }
                        DeletePluginRpcOutcome::Fallback(msg) => {
                            crate::logging::info(&format!(
                                "Remote DeletePlugin RPC unavailable/failed for '{plugin_id}', falling back to controlled remote removal: {msg}"
                            ));
                        }
                    }
                }

                if !used_ls_rpc {
                    let (drc, _, derr) = run_remote_shell(
                        &target.transport,
                        REMOTE_REMOVE_PLUGIN_SCRIPT,
                        &["rmdir", &data_dir, &plugin_id, root_kind.as_remote_tag()],
                        None,
                        DIAG_TIMEOUT,
                    )
                    .await?;
                    if drc != 0 {
                        bail!("删除远端插件目录失败：{}", derr.trim());
                    }
                }
            }

            remove_plugin_entry_from_remote_config(&target.transport, &plugin_id).await?;
            let refreshed_mcp = best_effort_refresh_mcp_servers(remote).await;

            Ok(LsPluginActionResult {
                plugin_id,
                used_ls_rpc,
                refreshed_mcp,
                removed_symlink,
            })
        }
    }
}

const MARKETPLACE_RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MARKETPLACE_INSTALL_TIMEOUT: Duration = Duration::from_secs(60);
const PLUGIN_AUTH_RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CATALOG_ID_LEN: usize = 256;
const MAX_AUTH_IDENTIFIER_LEN: usize = 128;
const MAX_AUTH_ACCOUNT_ID_LEN: usize = 256;
const MAX_AUTH_SECRET_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceCustomizationInfo {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub marketplace: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force_disabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_hooks: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceInstallConflict {
    #[serde(default)]
    pub install_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default)]
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceInstallResult {
    #[serde(default)]
    pub success: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict: Option<MarketplaceInstallConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginAuthAccountItem {
    #[serde(default)]
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
    #[serde(default)]
    pub needs_auth: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_auth_reason: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cannot_be_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginAuthProviderItem {
    #[serde(default)]
    pub plugin: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub provider_type: String,
    #[serde(default)]
    pub domains: Vec<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
    #[serde(default)]
    pub needs_auth: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_auth_reason: Option<String>,
    #[serde(default)]
    pub sign_in_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sign_in_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
    #[serde(default)]
    pub clis: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_url: Option<String>,
    #[serde(default)]
    pub accounts: Vec<PluginAuthAccountItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartPluginAuthSignInResult {
    pub auth_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmitPluginAuthSecretResult {
    #[serde(default)]
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

/// Validates a marketplace catalog ID against `/^[\w.@:/-]{1,256}$/` and rejects `.`/`..` path segments.
pub fn validate_marketplace_catalog_id(raw: &str) -> Result<String> {
    ensure!(
        !raw.is_empty() && raw.len() <= MAX_CATALOG_ID_LEN,
        "无效的扩展目录 ID：长度必须在 1 到 {MAX_CATALOG_ID_LEN} 个字符之间。"
    );
    ensure!(
        raw.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'@' | b':' | b'/' | b'-')),
        "无效的扩展目录 ID：仅允许字母、数字及 _ . @ : / - 字符。"
    );
    ensure!(
        !raw.split('/').any(|seg| seg == "." || seg == ".."),
        "无效的扩展目录 ID：不允许包含 '.' 或 '..' 路径段。"
    );
    Ok(raw.to_owned())
}

pub fn validate_optional_bundle_id(raw: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    ensure!(
        trimmed.len() <= MAX_CATALOG_ID_LEN && !trimmed.chars().any(char::is_control),
        "无效的 bundleId 参数。"
    );
    Ok(Some(trimmed.to_owned()))
}

pub fn validate_plugin_auth_provider(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && trimmed == raw && raw.chars().count() <= MAX_AUTH_IDENTIFIER_LEN,
        "无效的认证提供方标识（provider）。"
    );
    ensure!(
        !raw.chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\')),
        "认证提供方标识包含非法字符。"
    );
    Ok(raw.to_owned())
}

pub fn validate_plugin_auth_account_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty()
            && trimmed.len() <= MAX_AUTH_ACCOUNT_ID_LEN
            && !trimmed.chars().any(char::is_control),
        "无效的账号标识（accountId）。"
    );
    Ok(trimmed.to_owned())
}

pub fn validate_optional_plugin_auth_account_id(raw: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.trim().is_empty() {
        return Ok(None);
    }
    validate_plugin_auth_account_id(raw).map(Some)
}

/// Validates a secret / OAuth code / API key without ever echoing its value in error messages.
pub fn validate_plugin_auth_secret(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "认证凭据不能为空。");
    ensure!(
        trimmed.len() <= MAX_AUTH_SECRET_BYTES,
        "认证凭据长度超出允许范围。"
    );
    ensure!(
        !trimmed.chars().any(char::is_control),
        "认证凭据包含非法控制字符。"
    );
    Ok(trimmed.to_owned())
}

/// Validates an OAuth authorization URL returned by LS.
/// Strictly permits only `https://` or `http://localhost` / `http://127.0.0.1`.
pub fn validate_plugin_auth_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && !trimmed.chars().any(char::is_control),
        "语言服务器返回了无效的授权链接。"
    );
    let parsed = url::Url::parse(trimmed).context("授权链接格式无效")?;
    match parsed.scheme() {
        "https" => {
            ensure!(parsed.host().is_some(), "授权链接缺少有效主机名。");
            Ok(parsed.as_str().to_owned())
        }
        "http" => {
            ensure!(
                parsed.username().is_empty() && parsed.password().is_none(),
                "本地 HTTP 授权链接不允许携带用户信息。"
            );
            let is_allowed_local = match parsed.host() {
                Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
                Some(url::Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
                _ => false,
            };
            ensure!(
                is_allowed_local,
                "安全策略仅允许 https:// 或 http://localhost / http://127.0.0.1 授权链接。"
            );
            Ok(parsed.as_str().to_owned())
        }
        scheme => {
            bail!("安全策略拒绝打开非受信任协议的授权链接（{scheme}://）。");
        }
    }
}

pub fn plugin_auth_sign_in_mode_for_remote(is_remote_ssh: bool) -> &'static str {
    if is_remote_ssh {
        "PLUGIN_AUTH_SIGN_IN_MODE_PASTE"
    } else {
        "PLUGIN_AUTH_SIGN_IN_MODE_REDIRECT"
    }
}

fn format_connect_rpc_error(action_label: &str, status_code: u16, data: &Value) -> anyhow::Error {
    let code = data
        .get("code")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let raw_msg = data
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let detail = if !raw_msg.is_empty() {
        raw_msg.to_owned()
    } else if !code.is_empty() {
        code.to_owned()
    } else {
        format!("HTTP {status_code}")
    };

    if code == "unimplemented" || status_code == 501 {
        anyhow::anyhow!("{action_label}失败：当前语言服务器版本不支持此功能（{detail}）。")
    } else if status_code == 403 || code == "permission_denied" {
        anyhow::anyhow!("{action_label}被策略限制：{detail}")
    } else if status_code == 404 || code == "not_found" {
        anyhow::anyhow!("{action_label}失败（未找到目标）：{detail}")
    } else if code == "failed_precondition" {
        anyhow::anyhow!("{action_label}失败（前置条件不满足）：{detail}")
    } else if status_code == 400 || code == "invalid_argument" {
        anyhow::anyhow!("{action_label}参数无效：{detail}")
    } else if status_code == 503 || code == "unavailable" {
        anyhow::anyhow!("{action_label}失败（服务暂不可用）：{detail}")
    } else {
        anyhow::anyhow!("{action_label}失败（HTTP {status_code}）：{detail}")
    }
}

/// Parses `GetMarketplaceCustomization` response (`200 OK`).
/// Returns `None` when LS returns `200 {}` (catalog ID not found or marketplace disabled).
pub fn parse_marketplace_customization_response(
    catalog_id: &str,
    data: &Value,
) -> Option<MarketplaceCustomizationInfo> {
    let customization = data.get("customization")?.as_object()?;
    let id = non_empty_trimmed_str(customization.get("id")).unwrap_or_else(|| catalog_id.to_owned());
    let marketplace = non_empty_trimmed_str(customization.get("marketplace")).unwrap_or_default();
    let display_name =
        non_empty_trimmed_str(customization.get("displayName")).unwrap_or_else(|| id.clone());
    let description = non_empty_trimmed_str(customization.get("description")).unwrap_or_default();
    let logo = non_empty_trimmed_str(customization.get("logo"));

    let top_plugin = data.get("plugin").and_then(Value::as_object);
    let top_skill = data.get("skill").and_then(Value::as_object);

    let version = non_empty_trimmed_str(customization.get("version"))
        .or_else(|| top_plugin.and_then(|p| non_empty_trimmed_str(p.get("version"))));

    let cust_plugin = customization.get("plugin").filter(|v| !v.is_null());
    let cust_skill = customization.get("skill").filter(|v| !v.is_null());
    let kind = if cust_plugin.is_some() {
        "plugin".to_owned()
    } else if cust_skill.is_some() || top_skill.is_some() {
        "skill".to_owned()
    } else if id.contains("/skill/") {
        "skill".to_owned()
    } else {
        "plugin".to_owned()
    };

    let has_hooks = cust_plugin
        .and_then(Value::as_object)
        .and_then(|p| p.get("hasHooks"))
        .and_then(Value::as_bool);

    let author_obj = customization.get("author").and_then(Value::as_object);
    let author_name = author_obj.and_then(|a| non_empty_trimmed_str(a.get("name")));
    let author_url = author_obj.and_then(|a| non_empty_trimmed_str(a.get("url")));
    let homepage = non_empty_trimmed_str(customization.get("homepage"));
    let repository = non_empty_trimmed_str(customization.get("repository"));
    let force_disabled = customization.get("forceDisabled").and_then(Value::as_bool);
    let disabled_reason = non_empty_trimmed_str(customization.get("disabledReason"));

    let readme = top_plugin
        .and_then(|p| p.get("readme"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .or_else(|| {
            top_skill
                .and_then(|s| s.get("skillMd"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
        });

    Some(MarketplaceCustomizationInfo {
        id,
        marketplace,
        display_name,
        description,
        logo,
        version,
        kind,
        author_name,
        author_url,
        homepage,
        repository,
        force_disabled,
        disabled_reason,
        readme,
        has_hooks,
    })
}

fn extract_conflict_from_message(msg: &str) -> (Option<String>, Option<String>) {
    let lower = msg.to_ascii_lowercase();
    let kind = if lower.contains("another plugin ") {
        Some("plugin".to_owned())
    } else if lower.contains("another skill ") {
        Some("skill".to_owned())
    } else {
        None
    };

    let install_dir = lower.find("in the folder \"").and_then(|idx| {
        let start = idx + "in the folder \"".len();
        let rest = msg.get(start..)?;
        let end = rest.find('"')?;
        let dir = rest[..end].trim();
        (!dir.is_empty()).then(|| dir.to_owned())
    });

    (install_dir, kind)
}

fn extract_conflict_from_connect_error(data: &Value) -> MarketplaceInstallConflict {
    let message = non_empty_trimmed_str(data.get("message"))
        .unwrap_or_else(|| "安装目标目录已被其他扩展占用。".to_owned());

    let mut install_dir: Option<String> = None;
    let mut kind: Option<String> = None;

    if let Some(details) = data.get("details").and_then(Value::as_array) {
        let mut fallback_dir: Option<String> = None;
        let mut fallback_kind: Option<String> = None;

        for detail in details {
            let candidate = detail
                .get("debug")
                .and_then(Value::as_object)
                .or_else(|| detail.as_object());
            let Some(obj) = candidate else {
                continue;
            };
            let reason = obj.get("reason").and_then(Value::as_str);
            let meta = obj.get("metadata").and_then(Value::as_object);
            let meta_dir = meta.and_then(|m| {
                non_empty_trimmed_str(m.get("install_dir"))
                    .or_else(|| non_empty_trimmed_str(m.get("installDir")))
            });
            let meta_kind = meta.and_then(|m| non_empty_trimmed_str(m.get("kind")));

            if reason == Some("MARKETPLACE_INSTALL_DIR_OCCUPIED") {
                install_dir = meta_dir;
                kind = meta_kind;
                break;
            }
            if fallback_dir.is_none() && meta_dir.is_some() {
                fallback_dir = meta_dir;
                fallback_kind = meta_kind;
            }
        }
        if install_dir.is_none() {
            install_dir = fallback_dir;
        }
        if kind.is_none() {
            kind = fallback_kind;
        }
    }

    if install_dir.is_none() || kind.is_none() {
        let (msg_dir, msg_kind) = extract_conflict_from_message(&message);
        if install_dir.is_none() {
            install_dir = msg_dir;
        }
        if kind.is_none() {
            kind = msg_kind;
        }
    }

    MarketplaceInstallConflict {
        install_dir: install_dir.unwrap_or_default(),
        kind,
        message,
    }
}

/// Parses `InstallCustomization` HTTP status + JSON body.
/// Converts `409 Conflict` / `already_exists` into `Ok(MarketplaceInstallResult { success: false, conflict: Some(...), .. })`.
pub fn parse_install_marketplace_response(
    status_code: u16,
    data: &Value,
) -> Result<MarketplaceInstallResult> {
    if (200..300).contains(&status_code) {
        let success = data
            .get("success")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let message = non_empty_trimmed_str(data.get("message"));
        let install_dir = non_empty_trimmed_str(data.get("installDir"));
        return Ok(MarketplaceInstallResult {
            success,
            message,
            install_dir,
            conflict: None,
        });
    }

    let code = data
        .get("code")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if status_code == 409 || code == "already_exists" {
        let conflict = extract_conflict_from_connect_error(data);
        let message = Some(conflict.message.clone());
        return Ok(MarketplaceInstallResult {
            success: false,
            message,
            install_dir: None,
            conflict: Some(conflict),
        });
    }

    Err(format_connect_rpc_error("安装扩展", status_code, data))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPluginAuthAccount {
    #[serde(default)]
    account_id: String,
    #[serde(default)]
    alias: Option<String>,
    #[serde(default)]
    identity: Option<String>,
    #[serde(default)]
    needs_auth: bool,
    #[serde(default)]
    needs_auth_reason: Option<String>,
    #[serde(default)]
    is_default: bool,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    source: Option<Value>,
    #[serde(default)]
    cannot_be_default: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPluginAuthProvider {
    #[serde(default)]
    plugin: String,
    #[serde(default)]
    provider: String,
    #[serde(default, rename = "type")]
    provider_type: String,
    #[serde(default)]
    domains: Vec<String>,
    #[serde(default)]
    scopes: Vec<String>,
    #[serde(default)]
    connected: bool,
    #[serde(default)]
    identity: Option<String>,
    #[serde(default)]
    needs_auth: bool,
    #[serde(default)]
    needs_auth_reason: Option<String>,
    #[serde(default)]
    sign_in_pending: bool,
    #[serde(default)]
    last_sign_in_error: Option<String>,
    #[serde(default)]
    optional: Option<bool>,
    #[serde(default)]
    clis: Vec<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    setup_instructions: Option<String>,
    #[serde(default)]
    setup_url: Option<String>,
    #[serde(default)]
    accounts: Vec<RawPluginAuthAccount>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawListPluginAuthProvidersResponse {
    #[serde(default)]
    providers: Vec<RawPluginAuthProvider>,
}

fn clean_opt_str(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn map_plugin_auth_account_source(raw: Option<&Value>) -> Option<String> {
    let val = raw?;
    if let Some(s) = val.as_str() {
        match s.trim().to_ascii_uppercase().as_str() {
            "PLUGIN_AUTH_ACCOUNT_SOURCE_LOCAL" | "LOCAL" => Some("local".to_owned()),
            "PLUGIN_AUTH_ACCOUNT_SOURCE_REMOTE" | "REMOTE" => Some("remote".to_owned()),
            _ => None,
        }
    } else if let Some(n) = val.as_i64() {
        match n {
            1 => Some("local".to_owned()),
            2 => Some("remote".to_owned()),
            _ => None,
        }
    } else {
        None
    }
}

pub fn parse_list_plugin_auth_providers_response(
    data: &Value,
) -> Result<Vec<PluginAuthProviderItem>> {
    let parsed: RawListPluginAuthProvidersResponse =
        serde_json::from_value(data.clone()).context("解析插件认证提供方列表失败")?;
    let mut out = Vec::with_capacity(parsed.providers.len());
    for raw in parsed.providers {
        let accounts = raw
            .accounts
            .into_iter()
            .map(|acct| PluginAuthAccountItem {
                account_id: acct.account_id.trim().to_owned(),
                alias: clean_opt_str(acct.alias),
                identity: clean_opt_str(acct.identity),
                needs_auth: acct.needs_auth,
                needs_auth_reason: clean_opt_str(acct.needs_auth_reason),
                is_default: acct.is_default,
                label: clean_opt_str(acct.label),
                source: map_plugin_auth_account_source(acct.source.as_ref()),
                cannot_be_default: acct.cannot_be_default,
            })
            .collect();
        out.push(PluginAuthProviderItem {
            plugin: raw.plugin.trim().to_owned(),
            provider: raw.provider.trim().to_owned(),
            provider_type: raw.provider_type.trim().to_owned(),
            domains: raw.domains,
            scopes: raw.scopes,
            connected: raw.connected,
            identity: clean_opt_str(raw.identity),
            needs_auth: raw.needs_auth,
            needs_auth_reason: clean_opt_str(raw.needs_auth_reason),
            sign_in_pending: raw.sign_in_pending,
            last_sign_in_error: clean_opt_str(raw.last_sign_in_error),
            optional: raw.optional,
            clis: raw.clis,
            description: clean_opt_str(raw.description),
            setup_instructions: clean_opt_str(raw.setup_instructions),
            setup_url: clean_opt_str(raw.setup_url),
            accounts,
        });
    }
    Ok(out)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawStartPluginAuthSignInResponse {
    #[serde(default)]
    auth_url: Option<String>,
    #[serde(default)]
    account_id: Option<String>,
    #[serde(default)]
    mode: Option<Value>,
}

fn map_plugin_auth_sign_in_mode(raw: Option<&Value>, default_paste: bool) -> String {
    if let Some(val) = raw {
        if let Some(s) = val.as_str() {
            match s.trim().to_ascii_uppercase().as_str() {
                "PLUGIN_AUTH_SIGN_IN_MODE_PASTE" | "PASTE" => return "paste".to_owned(),
                "PLUGIN_AUTH_SIGN_IN_MODE_REDIRECT" | "REDIRECT" => return "redirect".to_owned(),
                _ => {}
            }
        } else if let Some(n) = val.as_i64() {
            match n {
                2 => return "paste".to_owned(),
                1 => return "redirect".to_owned(),
                _ => {}
            }
        }
    }
    if default_paste {
        "paste".to_owned()
    } else {
        "redirect".to_owned()
    }
}

pub fn parse_start_plugin_auth_sign_in_response(
    data: &Value,
    default_paste: bool,
) -> Result<StartPluginAuthSignInResult> {
    let parsed: RawStartPluginAuthSignInResponse =
        serde_json::from_value(data.clone()).context("解析插件授权登录响应失败")?;
    let raw_url = clean_opt_str(parsed.auth_url)
        .context("语言服务器未返回授权链接（authUrl 为空）。")?;
    let auth_url = validate_plugin_auth_url(&raw_url)?;
    let mode = map_plugin_auth_sign_in_mode(parsed.mode.as_ref(), default_paste);
    Ok(StartPluginAuthSignInResult {
        auth_url,
        account_id: clean_opt_str(parsed.account_id),
        mode,
    })
}

pub fn parse_submit_plugin_auth_secret_response(
    data: &Value,
) -> Result<SubmitPluginAuthSecretResult> {
    let mut parsed: SubmitPluginAuthSecretResult =
        serde_json::from_value(data.clone()).context("解析插件凭据提交响应失败")?;
    parsed.account_id = clean_opt_str(parsed.account_id);
    Ok(parsed)
}

pub async fn get_marketplace_customization(
    remote: &crate::remote::Remote,
    catalog_id: &str,
    include_preview: bool,
) -> Result<Option<MarketplaceCustomizationInfo>> {
    let catalog_id = validate_marketplace_catalog_id(catalog_id)?;
    let body = json!({
        "id": catalog_id,
        "includePreview": include_preview,
    });
    let (status, data) = remote
        .unary_response_with_timeout(
            "GetMarketplaceCustomization",
            body,
            MARKETPLACE_RPC_TIMEOUT,
        )
        .await?;
    if !status.is_success() {
        return Err(format_connect_rpc_error(
            "获取扩展目录信息",
            status.as_u16(),
            &data,
        ));
    }
    Ok(parse_marketplace_customization_response(&catalog_id, &data))
}

pub async fn install_marketplace_customization(
    remote: &crate::remote::Remote,
    catalog_id: &str,
    bundle_id: Option<&str>,
) -> Result<MarketplaceInstallResult> {
    let catalog_id = validate_marketplace_catalog_id(catalog_id)?;
    let bundle_id = validate_optional_bundle_id(bundle_id)?;
    let mut req = Map::new();
    req.insert("id".to_owned(), Value::String(catalog_id));
    if let Some(bid) = bundle_id {
        req.insert("bundleId".to_owned(), Value::String(bid));
    }
    let (status, data) = remote
        .unary_response_with_timeout(
            "InstallCustomization",
            Value::Object(req),
            MARKETPLACE_INSTALL_TIMEOUT,
        )
        .await?;
    parse_install_marketplace_response(status.as_u16(), &data)
}

pub async fn list_plugin_auth_providers(
    remote: &crate::remote::Remote,
    plugin_id: Option<&str>,
    sync_remote_sign_ins: Option<bool>,
) -> Result<Vec<PluginAuthProviderItem>> {
    let mut req = Map::new();
    if let Some(raw_pid) = plugin_id.map(str::trim).filter(|s| !s.is_empty()) {
        let pid = validate_ls_plugin_id(raw_pid)?;
        req.insert("plugin".to_owned(), Value::String(pid));
    }
    if let Some(sync) = sync_remote_sign_ins {
        req.insert("syncRemoteSignIns".to_owned(), Value::Bool(sync));
    }
    let (status, data) = remote
        .unary_response_with_timeout(
            "ListPluginAuthProviders",
            Value::Object(req),
            PLUGIN_AUTH_RPC_TIMEOUT,
        )
        .await?;
    if !status.is_success() {
        return Err(format_connect_rpc_error(
            "获取插件认证状态",
            status.as_u16(),
            &data,
        ));
    }
    parse_list_plugin_auth_providers_response(&data)
}

pub async fn start_plugin_auth_sign_in(
    remote: &crate::remote::Remote,
    plugin_id: &str,
    provider: &str,
    account_id: Option<&str>,
    add_account: Option<bool>,
    force_paste: bool,
) -> Result<StartPluginAuthSignInResult> {
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    let provider = validate_plugin_auth_provider(provider)?;
    let account_id = validate_optional_plugin_auth_account_id(account_id)?;
    let use_paste = force_paste || remote.is_ssh();
    let mode_enum = plugin_auth_sign_in_mode_for_remote(use_paste);

    let mut req = Map::new();
    req.insert("plugin".to_owned(), Value::String(plugin_id));
    req.insert("provider".to_owned(), Value::String(provider));
    req.insert("mode".to_owned(), Value::String(mode_enum.to_owned()));
    if let Some(aid) = account_id {
        req.insert("accountId".to_owned(), Value::String(aid));
    }
    if let Some(add) = add_account {
        req.insert("addAccount".to_owned(), Value::Bool(add));
    }

    let (status, data) = remote
        .unary_response_with_timeout(
            "StartPluginAuthSignIn",
            Value::Object(req),
            PLUGIN_AUTH_RPC_TIMEOUT,
        )
        .await?;
    if !status.is_success() {
        return Err(format_connect_rpc_error(
            "发起插件登录",
            status.as_u16(),
            &data,
        ));
    }
    parse_start_plugin_auth_sign_in_response(&data, use_paste)
}

pub async fn submit_plugin_auth_secret(
    remote: &crate::remote::Remote,
    plugin_id: &str,
    provider: &str,
    secret: &str,
    account_id: Option<&str>,
    add_account: Option<bool>,
) -> Result<SubmitPluginAuthSecretResult> {
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    let provider = validate_plugin_auth_provider(provider)?;
    let secret = validate_plugin_auth_secret(secret)?;
    let account_id = validate_optional_plugin_auth_account_id(account_id)?;

    let mut req = Map::new();
    req.insert("plugin".to_owned(), Value::String(plugin_id));
    req.insert("provider".to_owned(), Value::String(provider));
    req.insert("secret".to_owned(), Value::String(secret));
    if let Some(aid) = account_id {
        req.insert("accountId".to_owned(), Value::String(aid));
    }
    if let Some(add) = add_account {
        req.insert("addAccount".to_owned(), Value::Bool(add));
    }

    let (status, data) = remote
        .unary_response_with_timeout(
            "SignInPluginAuthProvider",
            Value::Object(req),
            PLUGIN_AUTH_RPC_TIMEOUT,
        )
        .await?;
    if !status.is_success() {
        return Err(format_connect_rpc_error(
            "提交插件认证凭据",
            status.as_u16(),
            &data,
        ));
    }
    parse_submit_plugin_auth_secret_response(&data)
}

pub async fn sign_out_plugin_auth_provider(
    remote: &crate::remote::Remote,
    plugin_id: &str,
    provider: &str,
    account_id: Option<&str>,
) -> Result<()> {
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    let provider = validate_plugin_auth_provider(provider)?;
    let account_id = validate_optional_plugin_auth_account_id(account_id)?;

    let mut req = Map::new();
    req.insert("plugin".to_owned(), Value::String(plugin_id));
    req.insert("provider".to_owned(), Value::String(provider));
    if let Some(aid) = account_id {
        req.insert("accountId".to_owned(), Value::String(aid));
    }

    let (status, data) = remote
        .unary_response_with_timeout(
            "SignOutPluginAuthProvider",
            Value::Object(req),
            PLUGIN_AUTH_RPC_TIMEOUT,
        )
        .await?;
    if !status.is_success() {
        return Err(format_connect_rpc_error(
            "退出插件登录",
            status.as_u16(),
            &data,
        ));
    }
    Ok(())
}

pub async fn set_default_plugin_auth_account(
    remote: &crate::remote::Remote,
    plugin_id: &str,
    provider: &str,
    account_id: &str,
) -> Result<()> {
    let plugin_id = validate_ls_plugin_id(plugin_id)?;
    let provider = validate_plugin_auth_provider(provider)?;
    let account_id = validate_plugin_auth_account_id(account_id)?;

    let body = json!({
        "plugin": plugin_id,
        "provider": provider,
        "accountId": account_id,
    });
    let (status, data) = remote
        .unary_response_with_timeout(
            "SetDefaultPluginAuthAccount",
            body,
            PLUGIN_AUTH_RPC_TIMEOUT,
        )
        .await?;
    if !status.is_success() {
        return Err(format_connect_rpc_error(
            "设置默认插件账号",
            status.as_u16(),
            &data,
        ));
    }
    Ok(())
}

fn conversation_stem(file_name: &str) -> Option<String> {
    let path = Path::new(file_name);
    let ext = path.extension()?.to_str()?;
    if !ext.eq_ignore_ascii_case("db") && !ext.eq_ignore_ascii_case("pb") {
        return None;
    }
    let stem = path.file_stem()?.to_str()?.trim();
    if stem.is_empty() {
        return None;
    }
    Some(stem.to_owned())
}

pub(crate) fn scan_orphan_conversations_in_dir(
    dir: &Path,
    known_ids: &[String],
) -> Result<Vec<OrphanConversation>> {
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let known: HashSet<&str> = known_ids.iter().map(String::as_str).collect();
    let mut by_id: HashMap<String, OrphanConversation> = HashMap::new();

    let read_dir = std::fs::read_dir(dir)
        .with_context(|| format!("Scanning conversations directory {}", dir.display()))?;
    for entry in read_dir.filter_map(std::result::Result::ok) {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let Some(cascade_id) = conversation_stem(&file_name) else {
            continue;
        };
        if known.contains(cascade_id.as_str()) {
            continue;
        }
        let size_bytes = meta.len();
        let modified_at = meta
            .modified()
            .map(system_time_to_iso8601)
            .unwrap_or_else(|_| format_unix_secs_iso8601(0));
        let candidate = OrphanConversation {
            cascade_id: cascade_id.clone(),
            path: entry.path().to_string_lossy().into_owned(),
            size_bytes,
            modified_at,
        };
        match by_id.get(&cascade_id) {
            Some(existing) if existing.size_bytes >= candidate.size_bytes => {}
            _ => {
                by_id.insert(cascade_id, candidate);
            }
        }
    }

    let mut list: Vec<OrphanConversation> = by_id.into_values().collect();
    list.sort_by(|a, b| {
        b.modified_at
            .cmp(&a.modified_at)
            .then_with(|| a.cascade_id.cmp(&b.cascade_id))
    });
    Ok(list)
}

pub(crate) fn parse_remote_orphan_lines(
    stdout: &str,
    known_ids: &[String],
) -> Vec<OrphanConversation> {
    let mut excluded: HashSet<String> = known_ids.iter().cloned().collect();
    let mut raw_entries: Vec<(u64, u64, String)> = Vec::new();

    for raw_line in stdout.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(sub_id) = line.strip_prefix("SUBAGENT\t") {
            let trimmed = sub_id.trim();
            if !trimmed.is_empty() {
                excluded.insert(trimmed.to_owned());
            }
            continue;
        }
        let mut parts = line.splitn(3, '\t');
        let (Some(size_s), Some(mtime_s), Some(path_s)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let size_bytes = size_s.trim().parse::<u64>().unwrap_or(0);
        let mtime_secs = mtime_s.trim().parse::<u64>().unwrap_or(0);
        raw_entries.push((size_bytes, mtime_secs, path_s.to_owned()));
    }

    let mut by_id: HashMap<String, OrphanConversation> = HashMap::new();
    for (size_bytes, mtime_secs, path_s) in raw_entries {
        let file_name = path_s.rsplit('/').next().unwrap_or(&path_s);
        let Some(cascade_id) = conversation_stem(file_name) else {
            continue;
        };
        if excluded.contains(&cascade_id) {
            continue;
        }
        let candidate = OrphanConversation {
            cascade_id: cascade_id.clone(),
            path: path_s,
            size_bytes,
            modified_at: format_unix_secs_iso8601(mtime_secs),
        };
        match by_id.get(&cascade_id) {
            Some(existing) if existing.size_bytes >= candidate.size_bytes => {}
            _ => {
                by_id.insert(cascade_id, candidate);
            }
        }
    }

    let mut list: Vec<OrphanConversation> = by_id.into_values().collect();
    list.sort_by(|a, b| {
        b.modified_at
            .cmp(&a.modified_at)
            .then_with(|| a.cascade_id.cmp(&b.cascade_id))
    });
    list
}

const SUMMARY_QUERY_PYTHON: &str = r#"
import sqlite3, sys
from pathlib import Path

with sqlite3.connect(Path(sys.argv[1]).absolute().as_uri() + "?mode=ro", uri=True) as conn:
    rows = conn.execute(sys.argv[2]).fetchall()
for (value,) in rows:
    if value is not None:
        print(value)
"#;

async fn query_summary_db(
    transport: &TargetTransport,
    data_dir: &str,
    sql: &str,
) -> Result<Option<String>> {
    match transport {
        TargetTransport::Local => {
            let db = std::env::home_dir()
                .context("Could not find home directory")?
                .join(".gemini")
                .join(data_dir)
                .join("conversation_summaries.db");
            query_local_summary_db(&db, sql).await
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
db="$HOME/.gemini/$1/conversation_summaries.db"
[ -e "$db" ] || exit 3
if command -v python3 >/dev/null 2>&1 && python3 -c "$2" "$db" "$3"; then
  exit 0
fi
if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 -readonly "$db" "$3" || exit 1
else
  echo 'Could not read the conversation summary database with Python or SQLite.' >&2
  exit 1
fi
"#;
            let (code, stdout, stderr) = run_remote_shell(
                transport,
                script,
                &[data_dir, SUMMARY_QUERY_PYTHON, sql],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            match code {
                0 => Ok(Some(stdout)),
                3 => Ok(None),
                _ => bail!(
                    "Could not read the conversation summary database: {}",
                    stderr.trim()
                ),
            }
        }
    }
}

async fn query_local_summary_db(db: &Path, sql: &str) -> Result<Option<String>> {
    match fs::metadata(db).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err).context("Accessing the conversation summary database"),
    }
    let mut errors = Vec::new();
    for program in ["python3", "python", "sqlite3"] {
        let mut cmd = hidden_command(program);
        if program == "sqlite3" {
            cmd.arg("-readonly");
        } else {
            cmd.args(["-c", SUMMARY_QUERY_PYTHON]);
        }
        cmd.arg(db).arg(sql).kill_on_drop(true);
        match tokio::time::timeout(Duration::from_secs(5), cmd.output()).await {
            Ok(Ok(out)) if out.status.success() => return Ok(Some(String::from_utf8(out.stdout)?)),
            Ok(Ok(out)) => errors.push(format!(
                "{program}: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )),
            Ok(Err(err)) => errors.push(format!("{program}: {err}")),
            Err(err) => errors.push(format!("{program}: {err}")),
        }
    }
    bail!(
        "Could not read the conversation summary database: {}",
        errors.join("; ")
    )
}

const SUMMARY_TABLES_QUERY: &str = "SELECT name FROM sqlite_master WHERE type = 'table'";

fn subagent_query(tables: &str) -> Result<String> {
    let tables: HashSet<&str> = tables.lines().map(str::trim).collect();
    let mut queries = Vec::new();
    if tables.contains("conversation_summaries") {
        queries.push("SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id != '' OR nesting_depth > 0");
    }
    if tables.contains("conversation_parents") {
        queries.push("SELECT conversation_id FROM conversation_parents");
    }
    ensure!(
        !queries.is_empty(),
        "Unrecognized conversation summary database schema."
    );
    if tables.contains("conversations_fts") {
        queries.push("SELECT conversation_id FROM conversations_fts WHERE archived != 0");
    }
    Ok(queries.join(" UNION "))
}

pub async fn scan_orphan_conversations(
    target: &ResolvedTarget,
    data_dir_name: &str,
    known_ids: &[String],
) -> Result<Vec<OrphanConversation>> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let mut known_ids = known_ids.to_vec();
    if let Some(tables) =
        query_summary_db(&target.transport, &data_dir, SUMMARY_TABLES_QUERY).await?
    {
        let sql = subagent_query(&tables)?;
        let subagents = query_summary_db(&target.transport, &data_dir, &sql)
            .await?
            .context("The conversation summary database disappeared during the scan")?;
        known_ids.extend(
            subagents
                .lines()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
        );
    }

    match &target.transport {
        TargetTransport::Local => {
            let home = std::env::home_dir().context("Could not find home directory")?;
            let conv_dir = home.join(".gemini").join(&data_dir).join("conversations");
            tokio::task::spawn_blocking(move || {
                scan_orphan_conversations_in_dir(&conv_dir, &known_ids)
            })
            .await
            .context("scan_orphan_conversations worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
root="$HOME/.gemini/$1"
dir="$root/conversations"
if [ ! -d "$dir" ]; then
  exit 0
fi
for f in "$dir"/*.db "$dir"/*.pb; do
  [ -f "$f" ] || continue
  if size_mtime=$(stat -c '%s	%Y' -- "$f" 2>/dev/null); then
    printf '%s\t%s\n' "$size_mtime" "$f"
  elif size_mtime=$(stat -f '%z	%m' -- "$f" 2>/dev/null); then
    printf '%s\t%s\n' "$size_mtime" "$f"
  else
    sz=$(wc -c < "$f" 2>/dev/null | tr -d ' ')
    printf '%s\t0\t%s\n' "${sz:-0}" "$f"
  fi
done
"#;
            let (code, stdout, stderr) =
                run_remote_shell(&target.transport, script, &[&data_dir], None, DIAG_TIMEOUT)
                    .await?;
            if code != 0 {
                bail!("Failed scanning remote conversations: {}", stderr.trim());
            }
            Ok(parse_remote_orphan_lines(&stdout, &known_ids))
        }
    }
}

fn sanitize_host_filename(host: &str) -> String {
    let cleaned: String = host
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '.' || c == '_');
    if trimmed.is_empty() {
        "local".to_owned()
    } else {
        trimmed.chars().take(64).collect()
    }
}

pub async fn snapshot_conversation_index(
    app_data_dir: &Path,
    host: &str,
    ids: &[String],
) -> Result<SnapshotResult> {
    let snapshots_dir = app_data_dir.join("snapshots");
    fs::create_dir_all(&snapshots_dir)
        .await
        .with_context(|| format!("Creating snapshots directory {}", snapshots_dir.display()))?;

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let date_str = format_utc_date(now_secs);
    let created_at = format_unix_secs_iso8601(now_secs);
    let safe_host = sanitize_host_filename(host);

    let mut seen = HashSet::new();
    let mut unique_ids = Vec::with_capacity(ids.len());
    for id in ids {
        let trimmed = id.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            unique_ids.push(trimmed.to_owned());
        }
    }
    let count = unique_ids.len();

    let payload = json!({
        "host": host,
        "date": date_str,
        "createdAt": created_at,
        "count": count,
        "cascadeIds": unique_ids,
    });
    let serialized = format!("{}\n", serde_json::to_string_pretty(&payload)?);
    let target_path = snapshots_dir.join(format!("{date_str}_{safe_host}.json"));
    write_atomic_local(&target_path, &serialized).await?;

    Ok(SnapshotResult {
        snapshot_path: target_path.display().to_string(),
        count,
    })
}

pub(crate) fn tail_lines_from_str(text: &str, lines: usize) -> String {
    if lines == 0 || text.is_empty() {
        return String::new();
    }
    let collected: Vec<&str> = text.lines().collect();
    let start = collected.len().saturating_sub(lines);
    collected[start..].join("\n")
}

fn read_app_log_tail_sync(log_path: &Path, lines: usize) -> Result<String> {
    if lines == 0 {
        return Ok(String::new());
    }
    let cap_lines = lines.min(MAX_LOG_TAIL_LINES);
    let mut file = match std::fs::File::open(log_path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(err) => return Err(err).with_context(|| format!("Opening log {}", log_path.display())),
    };
    let len = file.metadata()?.len();
    let mut seeked = false;
    if len > MAX_LOG_TAIL_BYTES {
        file.seek(SeekFrom::Start(len - MAX_LOG_TAIL_BYTES))?;
        seeked = true;
    }
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)?;
    let lossy = String::from_utf8_lossy(&buf);
    let slice = if seeked {
        match lossy.find('\n') {
            Some(pos) => &lossy[pos + 1..],
            None => lossy.as_ref(),
        }
    } else {
        lossy.as_ref()
    };
    Ok(tail_lines_from_str(slice, cap_lines))
}

pub async fn read_app_log_tail(log_path: &Path, lines: usize) -> Result<String> {
    let path: PathBuf = log_path.to_path_buf();
    tokio::task::spawn_blocking(move || read_app_log_tail_sync(&path, lines))
        .await
        .context("read_app_log_tail worker panicked")?
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLogTail {
    pub content: String,
    pub truncated: bool,
    pub size_bytes: u64,
    pub exists: bool,
}

fn normalize_and_validate_task_log_path(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && !trimmed.contains('\0'),
        "Invalid task log path."
    );
    let stripped = if let Some(rest) = trimmed.strip_prefix("file://") {
        // Handle file:///C:/... on Windows and file:///root/... on Linux
        let bytes = rest.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' {
            rest[1..].to_owned()
        } else {
            rest.to_owned()
        }
    } else {
        trimmed.to_owned()
    };
    let normalized = stripped.replace('\\', "/");
    ensure!(
        !normalized.split('/').any(|seg| seg == ".."),
        "Path traversal is not allowed in task log path."
    );
    let allowed_dir = normalized.contains("/.gemini/")
        && normalized.contains("/.system_generated/")
        && (normalized.contains("/tasks/") || normalized.contains("/steps/"));
    let allowed_ext = normalized.ends_with(".log") || normalized.ends_with("/output.txt");
    ensure!(
        allowed_dir && allowed_ext,
        "Task log access is restricted to Antigravity task/step log files."
    );
    Ok(stripped)
}

fn read_local_task_log_tail_sync(path: &Path, max_bytes: usize) -> Result<TaskLogTail> {
    use std::io::{Read, Seek, SeekFrom};
    if !path.is_file() {
        return Ok(TaskLogTail {
            content: String::new(),
            truncated: false,
            size_bytes: 0,
            exists: false,
        });
    }
    let mut file = std::fs::File::open(path)
        .with_context(|| format!("Failed to open task log {}", path.display()))?;
    let size_bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
    let cap = max_bytes.clamp(1024, 65_536) as u64;
    let truncated = size_bytes > cap;
    if truncated {
        let _ = file.seek(SeekFrom::Start(size_bytes - cap));
    }
    let mut buf = Vec::with_capacity(size_bytes.min(cap) as usize);
    file.read_to_end(&mut buf)?;
    let raw = String::from_utf8_lossy(&buf);
    let content = if truncated {
        // Skip potentially partial first line when seeking mid-file
        match raw.find('\n') {
            Some(idx) if idx + 1 < raw.len() => raw[idx + 1..].to_owned(),
            _ => raw.into_owned(),
        }
    } else {
        raw.into_owned()
    };
    Ok(TaskLogTail {
        content,
        truncated,
        size_bytes,
        exists: true,
    })
}

pub async fn read_task_log_tail(
    target: &ResolvedTarget,
    raw_path: &str,
    max_bytes: usize,
) -> Result<TaskLogTail> {
    let valid_path = normalize_and_validate_task_log_path(raw_path)?;
    let cap = max_bytes.clamp(1024, 65_536);

    match &target.transport {
        TargetTransport::Local => {
            let path = PathBuf::from(valid_path);
            tokio::task::spawn_blocking(move || read_local_task_log_tail_sync(&path, cap))
                .await
                .context("read_task_log_tail worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let cap_str = cap.to_string();
            let script = r#"
p="$1"
cap="$2"
if [ ! -f "$p" ]; then
  printf 'MISSING\n'
  exit 0
fi
sz=$(stat -c '%s' -- "$p" 2>/dev/null || stat -f '%z' -- "$p" 2>/dev/null || wc -c < "$p" | tr -d ' ')
printf 'SIZE:%s\n' "${sz:-0}"
tail -c "$cap" -- "$p" 2>/dev/null || true
"#;
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&valid_path, &cap_str],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            if code != 0 {
                bail!("Failed to read remote task log: {}", stderr.trim());
            }
            if stdout.starts_with("MISSING") {
                return Ok(TaskLogTail {
                    content: String::new(),
                    truncated: false,
                    size_bytes: 0,
                    exists: false,
                });
            }
            let (header, rest) = match stdout.split_once('\n') {
                Some((h, r)) => (h, r),
                None => (stdout.as_str(), ""),
            };
            let size_bytes = header
                .strip_prefix("SIZE:")
                .and_then(|v| v.trim().parse::<u64>().ok())
                .unwrap_or(rest.len() as u64);
            let truncated = size_bytes > cap as u64;
            let content = if truncated {
                match rest.find('\n') {
                    Some(idx) if idx + 1 < rest.len() => rest[idx + 1..].to_owned(),
                    _ => rest.to_owned(),
                }
            } else {
                rest.to_owned()
            };
            Ok(TaskLogTail {
                content,
                truncated,
                size_bytes,
                exists: true,
            })
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineImageData {
    pub data_url: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub resolved_path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactFileContent {
    pub path: String,
    pub name: String,
    pub content: String,
    pub size_bytes: u64,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlEntryData {
    pub path: String,
    pub base_dir: String,
    pub name: String,
    pub raw_html: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDroppedFileData {
    pub kind: String, // "image" | "text" | "path_only"
    pub name: String,
    pub size_bytes: u64,
    pub is_dir: bool,
    pub mime_type: Option<String>,
    pub base64: Option<String>,
    pub data_url: Option<String>,
    pub text: Option<String>,
    pub truncated: bool,
}

const MAX_INLINE_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_ARTIFACT_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PREVIEW_ASSET_BYTES: u64 = 15 * 1024 * 1024;
const MAX_DROPPED_TEXT_BYTES: u64 = 512 * 1024;

fn percent_decode_path(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_owned())
}

fn strip_file_uri_for_read(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("file://") {
        if let Ok(parsed) = url::Url::parse(trimmed) {
            if let Ok(pb) = parsed.to_file_path() {
                return pb.to_string_lossy().into_owned();
            }
            let decoded = percent_decode_path(parsed.path());
            let bytes = decoded.as_bytes();
            if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' {
                return decoded[1..].to_owned();
            }
            return decoded;
        }
        if let Some(rest) = trimmed.strip_prefix("file://") {
            let no_frag = rest.split(['#', '?']).next().unwrap_or(rest);
            let decoded = percent_decode_path(no_frag);
            let bytes = decoded.as_bytes();
            if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' {
                return decoded[1..].to_owned();
            }
            return decoded;
        }
    }
    trimmed
        .split(['#', '?'])
        .next()
        .unwrap_or(trimmed)
        .to_owned()
}

fn is_windows_drive_str(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn is_brain_artifact_path(normalized: &str) -> bool {
    (normalized.contains("/.gemini/") || normalized.starts_with("~/.gemini/"))
        && normalized.contains("/brain/")
}

fn is_inside_project_root(normalized_path: &str, project_root: &str) -> bool {
    let proj = project_root.trim().replace('\\', "/");
    let proj = proj.trim_end_matches('/');
    if proj.is_empty() {
        return false;
    }
    if is_windows_drive_str(proj) || is_windows_drive_str(normalized_path) {
        let lp = normalized_path.to_ascii_lowercase();
        let lr = proj.to_ascii_lowercase();
        lp == lr || lp.starts_with(&format!("{lr}/"))
    } else {
        normalized_path == proj || normalized_path.starts_with(&format!("{proj}/"))
    }
}

fn infer_image_mime(normalized: &str) -> Option<&'static str> {
    let ext = normalized.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

fn resolve_and_validate_image_path(
    raw: &str,
    project: Option<&str>,
) -> Result<(String, &'static str)> {
    let stripped = strip_file_uri_for_read(raw);
    ensure!(
        !stripped.is_empty() && !stripped.contains('\0'),
        "Invalid image path."
    );
    let mut normalized = stripped.replace('\\', "/");
    ensure!(
        !normalized.split('/').any(|seg| seg == ".."),
        "Path traversal is not allowed in image path."
    );

    let is_abs = normalized.starts_with('/')
        || normalized.starts_with("~/")
        || is_windows_drive_str(&normalized);
    if !is_abs {
        if let Some(proj) = project.map(str::trim).filter(|p| !p.is_empty()) {
            let proj_norm = proj.replace('\\', "/");
            let proj_clean = proj_norm.trim_end_matches('/');
            let rel = normalized.trim_start_matches("./");
            normalized = format!("{proj_clean}/{rel}");
        } else {
            bail!("Relative image path requires an active project.");
        }
    }

    let allowed = is_brain_artifact_path(&normalized)
        || project.is_some_and(|p| is_inside_project_root(&normalized, p));
    ensure!(
        allowed,
        "Image access is restricted to the active project or ~/.gemini/.../brain/."
    );

    let mime = infer_image_mime(&normalized)
        .ok_or_else(|| anyhow::anyhow!("Unsupported image file extension."))?;

    Ok((normalized, mime))
}

fn resolve_and_validate_artifact_path(raw: &str) -> Result<String> {
    let stripped = strip_file_uri_for_read(raw);
    ensure!(
        !stripped.is_empty() && !stripped.contains('\0'),
        "Invalid artifact path."
    );
    let normalized = stripped.replace('\\', "/");
    ensure!(
        !normalized.split('/').any(|seg| seg == ".."),
        "Path traversal is not allowed in artifact path."
    );
    ensure!(
        is_brain_artifact_path(&normalized),
        "Artifact preview is restricted to files inside ~/.gemini/.../brain/."
    );
    Ok(normalized)
}

fn expand_local_tilde(path_str: &str) -> Result<PathBuf> {
    if let Some(rest) = path_str.strip_prefix("~/") {
        let home = std::env::home_dir().context("Could not resolve home directory")?;
        Ok(home.join(rest))
    } else {
        Ok(PathBuf::from(path_str))
    }
}

pub async fn read_inline_image(
    target: &ResolvedTarget,
    raw_path: &str,
    project: Option<&str>,
) -> Result<InlineImageData> {
    let (valid_path, mime) = resolve_and_validate_image_path(raw_path, project)?;

    match &target.transport {
        TargetTransport::Local => {
            let local_path = expand_local_tilde(&valid_path)?;
            let valid_owned = valid_path.clone();
            tokio::task::spawn_blocking(move || -> Result<InlineImageData> {
                ensure!(
                    local_path.is_file(),
                    "图片文件不存在：{}",
                    local_path.display()
                );
                let meta = std::fs::metadata(&local_path)?;
                let size_bytes = meta.len();
                ensure!(
                    size_bytes <= MAX_INLINE_IMAGE_BYTES,
                    "图片体积过大（{} 字节，上限 10 MB）",
                    size_bytes
                );
                let bytes = std::fs::read(&local_path)?;
                let b64 = STANDARD.encode(&bytes);
                Ok(InlineImageData {
                    data_url: format!("data:{mime};base64,{b64}"),
                    mime_type: mime.to_owned(),
                    size_bytes,
                    resolved_path: valid_owned,
                })
            })
            .await
            .context("read_inline_image worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
p="$1"
case "$p" in
  "~/"*) p="$HOME/${p#\~/}" ;;
esac
if [ ! -f "$p" ]; then
  printf 'ERR:NOT_FOUND\n'
  exit 0
fi
sz=$(stat -c '%s' -- "$p" 2>/dev/null || stat -f '%z' -- "$p" 2>/dev/null || wc -c < "$p" | tr -d ' ')
if [ "${sz:-0}" -gt 10485760 ]; then
  printf 'ERR:TOO_LARGE:%s\n' "${sz:-0}"
  exit 0
fi
printf 'OK:%s\n' "${sz:-0}"
base64 < "$p" | tr -d '\r\n'
printf '\n'
"#;
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&valid_path],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            if code != 0 {
                bail!("读取远端图片失败：{}", stderr.trim());
            }
            if stdout.starts_with("ERR:NOT_FOUND") {
                bail!("图片文件不存在：{valid_path}");
            }
            if let Some(rest) = stdout.strip_prefix("ERR:TOO_LARGE:") {
                bail!("图片体积过大（{} 字节，上限 10 MB）", rest.trim());
            }
            let (header, body) = stdout
                .split_once('\n')
                .ok_or_else(|| anyhow::anyhow!("远端图片输出格式异常"))?;
            let size_bytes = header
                .strip_prefix("OK:")
                .and_then(|v| v.trim().parse::<u64>().ok())
                .unwrap_or(0);
            let b64 = body.trim();
            ensure!(!b64.is_empty(), "图片内容为空");
            Ok(InlineImageData {
                data_url: format!("data:{mime};base64,{b64}"),
                mime_type: mime.to_owned(),
                size_bytes,
                resolved_path: valid_path,
            })
        }
    }
}

pub async fn read_artifact_file(
    target: &ResolvedTarget,
    raw_path: &str,
) -> Result<ArtifactFileContent> {
    let valid_path = resolve_and_validate_artifact_path(raw_path)?;
    let name = valid_path
        .rsplit('/')
        .next()
        .unwrap_or(&valid_path)
        .to_owned();

    match &target.transport {
        TargetTransport::Local => {
            let local_path = expand_local_tilde(&valid_path)?;
            let valid_owned = valid_path.clone();
            let name_owned = name.clone();
            tokio::task::spawn_blocking(move || -> Result<ArtifactFileContent> {
                ensure!(
                    local_path.is_file(),
                    "文档文件不存在：{}",
                    local_path.display()
                );
                let meta = std::fs::metadata(&local_path)?;
                let size_bytes = meta.len();
                let truncated = size_bytes > MAX_ARTIFACT_FILE_BYTES;
                let mut file = std::fs::File::open(&local_path)?;
                let to_read = size_bytes.min(MAX_ARTIFACT_FILE_BYTES) as usize;
                let mut buf = vec![0u8; to_read];
                file.read_exact(&mut buf)?;
                Ok(ArtifactFileContent {
                    path: valid_owned,
                    name: name_owned,
                    content: String::from_utf8_lossy(&buf).into_owned(),
                    size_bytes,
                    truncated,
                })
            })
            .await
            .context("read_artifact_file worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
p="$1"
case "$p" in
  "~/"*) p="$HOME/${p#\~/}" ;;
esac
if [ ! -f "$p" ]; then
  printf 'ERR:NOT_FOUND\n'
  exit 0
fi
sz=$(stat -c '%s' -- "$p" 2>/dev/null || stat -f '%z' -- "$p" 2>/dev/null || wc -c < "$p" | tr -d ' ')
printf 'OK:%s\n' "${sz:-0}"
head -c 2097152 -- "$p"
"#;
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&valid_path],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            if code != 0 {
                bail!("读取远端文档失败：{}", stderr.trim());
            }
            if stdout.starts_with("ERR:NOT_FOUND") {
                bail!("文档文件不存在：{valid_path}");
            }
            let (header, body) = stdout
                .split_once('\n')
                .ok_or_else(|| anyhow::anyhow!("远端文档输出格式异常"))?;
            let size_bytes = header
                .strip_prefix("OK:")
                .and_then(|v| v.trim().parse::<u64>().ok())
                .unwrap_or(body.len() as u64);
            Ok(ArtifactFileContent {
                path: valid_path,
                name,
                content: body.to_owned(),
                size_bytes,
                truncated: size_bytes > MAX_ARTIFACT_FILE_BYTES,
            })
        }
    }
}

fn resolve_and_validate_html_path(raw: &str, project: Option<&str>) -> Result<String> {
    let stripped = strip_file_uri_for_read(raw);
    ensure!(
        !stripped.is_empty() && !stripped.contains('\0'),
        "Invalid HTML path."
    );
    let mut normalized = stripped.replace('\\', "/");
    ensure!(
        !normalized.split('/').any(|seg| seg == ".."),
        "Path traversal is not allowed in HTML path."
    );
    let is_abs = normalized.starts_with('/')
        || normalized.starts_with("~/")
        || is_windows_drive_str(&normalized);
    if !is_abs {
        if let Some(proj) = project.map(str::trim).filter(|p| !p.is_empty()) {
            let proj_norm = proj.replace('\\', "/");
            let proj_clean = proj_norm.trim_end_matches('/');
            let rel = normalized.trim_start_matches("./");
            normalized = format!("{proj_clean}/{rel}");
        } else {
            bail!("Relative HTML path requires an active project.");
        }
    }
    let allowed = is_brain_artifact_path(&normalized)
        || project.is_some_and(|p| is_inside_project_root(&normalized, p));
    ensure!(
        allowed,
        "HTML preview is restricted to the active project or ~/.gemini/.../brain/."
    );
    let low = normalized.to_ascii_lowercase();
    ensure!(
        low.ends_with(".html") || low.ends_with(".htm"),
        "HTML preview only supports .html or .htm files."
    );
    Ok(normalized)
}

fn infer_preview_asset_mime(normalized: &str) -> &'static str {
    if let Some(img) = infer_image_mime(normalized) {
        return img;
    }
    let ext = normalized
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "txt" | "md" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn resolve_preview_asset_path(
    base_dir: &str,
    raw_rel: &str,
    project: Option<&str>,
) -> Result<(String, &'static str)> {
    let no_frag = raw_rel.split(['#', '?']).next().unwrap_or(raw_rel);
    let decoded = percent_decode_path(no_frag);
    let trimmed = decoded.trim().replace('\\', "/");
    let rel = trimmed.trim_start_matches('/').trim_start_matches("./");
    ensure!(
        !rel.is_empty() && !rel.contains('\0'),
        "Invalid preview asset path."
    );
    ensure!(
        !rel.split('/').any(|seg| seg == ".."),
        "Path traversal is not allowed in preview asset path."
    );
    let base_clean = base_dir.replace('\\', "/");
    let base_clean = base_clean.trim_end_matches('/');
    let full = format!("{base_clean}/{rel}");
    let allowed = is_inside_project_root(&full, base_clean)
        || is_brain_artifact_path(&full)
        || project.is_some_and(|p| is_inside_project_root(&full, p));
    ensure!(allowed, "Preview asset outside allowed directory.");
    let mime = infer_preview_asset_mime(&full);
    Ok((full, mime))
}

pub async fn read_html_entry(
    target: &ResolvedTarget,
    raw_path: &str,
    project: Option<&str>,
) -> Result<HtmlEntryData> {
    let valid_path = resolve_and_validate_html_path(raw_path, project)?;
    let (base_dir, name) = match valid_path.rsplit_once('/') {
        Some((dir, fname)) => (
            if dir.is_empty() { "/".to_owned() } else { dir.to_owned() },
            fname.to_owned(),
        ),
        None => (".".to_owned(), valid_path.clone()),
    };

    match &target.transport {
        TargetTransport::Local => {
            let local_path = expand_local_tilde(&valid_path)?;
            let valid_owned = valid_path.clone();
            let base_owned = base_dir.clone();
            let name_owned = name.clone();
            tokio::task::spawn_blocking(move || -> Result<HtmlEntryData> {
                ensure!(
                    local_path.is_file(),
                    "HTML 文件不存在：{}",
                    local_path.display()
                );
                let meta = std::fs::metadata(&local_path)?;
                let size_bytes = meta.len();
                ensure!(
                    size_bytes <= MAX_ARTIFACT_FILE_BYTES,
                    "HTML 文件体积过大（{} 字节，上限 2 MB）",
                    size_bytes
                );
                let raw_html = std::fs::read_to_string(&local_path)?;
                Ok(HtmlEntryData {
                    path: valid_owned,
                    base_dir: base_owned,
                    name: name_owned,
                    raw_html,
                    size_bytes,
                })
            })
            .await
            .context("read_html_entry worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
p="$1"
case "$p" in
  "~/"*) p="$HOME/${p#\~/}" ;;
esac
if [ ! -f "$p" ]; then
  printf 'ERR:NOT_FOUND\n'
  exit 0
fi
sz=$(stat -c '%s' -- "$p" 2>/dev/null || stat -f '%z' -- "$p" 2>/dev/null || wc -c < "$p" | tr -d ' ')
if [ "${sz:-0}" -gt 2097152 ]; then
  printf 'ERR:TOO_LARGE:%s\n' "$sz"
  exit 0
fi
printf 'OK:%s\n' "${sz:-0}"
cat -- "$p"
"#;
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&valid_path],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            if code != 0 {
                bail!("读取远端 HTML 失败：{}", stderr.trim());
            }
            if stdout.starts_with("ERR:NOT_FOUND") {
                bail!("HTML 文件不存在：{valid_path}");
            }
            if let Some(rest) = stdout.strip_prefix("ERR:TOO_LARGE:") {
                bail!("HTML 文件体积过大（{} 字节，上限 2 MB）", rest.trim());
            }
            let (header, body) = stdout
                .split_once('\n')
                .ok_or_else(|| anyhow::anyhow!("远端 HTML 输出格式异常"))?;
            let size_bytes = header
                .strip_prefix("OK:")
                .and_then(|v| v.trim().parse::<u64>().ok())
                .unwrap_or(body.len() as u64);
            Ok(HtmlEntryData {
                path: valid_path,
                base_dir,
                name,
                raw_html: body.to_owned(),
                size_bytes,
            })
        }
    }
}

pub async fn read_preview_asset(
    target: &ResolvedTarget,
    base_dir: &str,
    raw_rel: &str,
    project: Option<&str>,
) -> Result<(Vec<u8>, &'static str)> {
    let (valid_path, mime) = resolve_preview_asset_path(base_dir, raw_rel, project)?;

    match &target.transport {
        TargetTransport::Local => {
            let local_path = expand_local_tilde(&valid_path)?;
            let base_local = expand_local_tilde(base_dir)?;
            let proj_owned = project.map(str::to_owned);
            tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, &'static str)> {
                let canon = std::fs::canonicalize(&local_path)
                    .with_context(|| format!("Preview asset not found: {}", local_path.display()))?;
                ensure!(canon.is_file(), "Preview asset is not a regular file.");
                let canon_s = canon.to_string_lossy().replace('\\', "/");
                let canon_s = canon_s.strip_prefix("//?/").unwrap_or(&canon_s);
                let base_canon = std::fs::canonicalize(&base_local).ok().map(|p| {
                    let s = p.to_string_lossy().replace('\\', "/");
                    s.strip_prefix("//?/").unwrap_or(&s).to_owned()
                });
                let in_base = base_canon
                    .as_deref()
                    .is_some_and(|b| is_inside_project_root(canon_s, b));
                let in_proj = proj_owned.as_deref().is_some_and(|p| {
                    let pc = std::fs::canonicalize(p)
                        .ok()
                        .map(|c| {
                            let s = c.to_string_lossy().replace('\\', "/");
                            s.strip_prefix("//?/").unwrap_or(&s).to_owned()
                        })
                        .unwrap_or_else(|| p.replace('\\', "/"));
                    is_inside_project_root(canon_s, &pc)
                });
                ensure!(
                    in_base || in_proj || is_brain_artifact_path(canon_s),
                    "Preview asset symlink escapes allowed directory."
                );
                let meta = std::fs::metadata(&canon)?;
                ensure!(
                    meta.len() <= MAX_PREVIEW_ASSET_BYTES,
                    "Preview asset exceeds 15 MB limit."
                );
                let bytes = std::fs::read(&canon)?;
                Ok((bytes, mime))
            })
            .await
            .context("read_preview_asset worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
p="$1"
case "$p" in
  "~/"*) p="$HOME/${p#\~/}" ;;
esac
if [ ! -f "$p" ]; then
  printf 'ERR:NOT_FOUND\n'
  exit 0
fi
sz=$(stat -c '%s' -- "$p" 2>/dev/null || stat -f '%z' -- "$p" 2>/dev/null || wc -c < "$p" | tr -d ' ')
if [ "${sz:-0}" -gt 15728640 ]; then
  printf 'ERR:TOO_LARGE:%s\n' "$sz"
  exit 0
fi
printf 'OK\n'
base64 < "$p" | tr -d '\r\n'
"#;
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&valid_path],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            if code != 0 {
                bail!("读取远端预览资源失败：{}", stderr.trim());
            }
            if stdout.starts_with("ERR:NOT_FOUND") {
                bail!("预览资源不存在：{valid_path}");
            }
            if let Some(rest) = stdout.strip_prefix("ERR:TOO_LARGE:") {
                bail!("预览资源过大（{} 字节）", rest.trim());
            }
            let (_, body) = stdout
                .split_once('\n')
                .ok_or_else(|| anyhow::anyhow!("远端预览资源输出异常"))?;
            let bytes = STANDARD
                .decode(body.trim())
                .context("解码远端预览资源 base64 失败")?;
            Ok((bytes, mime))
        }
    }
}

pub async fn read_local_dropped_file(local_path: PathBuf) -> Result<LocalDroppedFileData> {
    tokio::task::spawn_blocking(move || -> Result<LocalDroppedFileData> {
        let meta = std::fs::metadata(&local_path)
            .with_context(|| format!("无法访问拖入的文件：{}", local_path.display()))?;
        let name = local_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| local_path.display().to_string());
        if meta.is_dir() {
            return Ok(LocalDroppedFileData {
                kind: "path_only".to_owned(),
                name,
                size_bytes: 0,
                is_dir: true,
                mime_type: None,
                base64: None,
                data_url: None,
                text: None,
                truncated: false,
            });
        }
        let size_bytes = meta.len();
        let norm = local_path.to_string_lossy().replace('\\', "/");
        if let Some(mime) = infer_image_mime(&norm) {
            ensure!(
                size_bytes <= MAX_INLINE_IMAGE_BYTES,
                "拖入的图片过大（{} 字节，上限 10 MB）",
                size_bytes
            );
            let bytes = std::fs::read(&local_path)?;
            let b64 = STANDARD.encode(&bytes);
            let data_url = format!("data:{mime};base64,{b64}");
            return Ok(LocalDroppedFileData {
                kind: "image".to_owned(),
                name,
                size_bytes,
                is_dir: false,
                mime_type: Some(mime.to_owned()),
                base64: Some(b64),
                data_url: Some(data_url),
                text: None,
                truncated: false,
            });
        }

        if size_bytes == 0 || size_bytes > MAX_DROPPED_TEXT_BYTES {
            return Ok(LocalDroppedFileData {
                kind: "path_only".to_owned(),
                name,
                size_bytes,
                is_dir: false,
                mime_type: None,
                base64: None,
                data_url: None,
                text: None,
                truncated: false,
            });
        }

        let bytes = std::fs::read(&local_path)?;
        // Reject binary files containing NUL bytes
        if bytes.iter().take(8192).any(|&b| b == 0) {
            return Ok(LocalDroppedFileData {
                kind: "path_only".to_owned(),
                name,
                size_bytes,
                is_dir: false,
                mime_type: None,
                base64: None,
                data_url: None,
                text: None,
                truncated: false,
            });
        }

        let text = String::from_utf8_lossy(&bytes).into_owned();
        Ok(LocalDroppedFileData {
            kind: "text".to_owned(),
            name,
            size_bytes,
            is_dir: false,
            mime_type: Some("text/plain".to_owned()),
            base64: None,
            data_url: None,
            text: Some(text),
            truncated: false,
        })
    })
    .await
    .context("read_local_dropped_file worker panicked")?
}

const MAX_SYMLINK_HOPS: usize = 40;

const REMOTE_READ_CUSTOMIZATION_SCRIPT: &str = r##"
spec="$1"
data_dir="$2"
case "$spec" in
  "__MCP__")
    if [ -f "$HOME/.gemini/$data_dir/mcp_config.json" ] || [ -L "$HOME/.gemini/$data_dir/mcp_config.json" ]; then
      target="$HOME/.gemini/$data_dir/mcp_config.json"
    elif [ -f "$HOME/.gemini/config/mcp_config.json" ] || [ -L "$HOME/.gemini/config/mcp_config.json" ]; then
      target="$HOME/.gemini/config/mcp_config.json"
    else
      exit 3
    fi
    ;;
  "__GEMINI_MD__")
    if [ -f "$HOME/.gemini/config/GEMINI.md" ] || [ -L "$HOME/.gemini/config/GEMINI.md" ]; then
      target="$HOME/.gemini/config/GEMINI.md"
    elif [ -f "$HOME/.gemini/GEMINI.md" ] || [ -L "$HOME/.gemini/GEMINI.md" ]; then
      target="$HOME/.gemini/GEMINI.md"
    else
      exit 3
    fi
    ;;
  "~/"*) target="$HOME/${spec#\~/}" ;;
  *) target="$spec" ;;
esac
if [ ! -e "$target" ] && [ ! -L "$target" ]; then exit 3; fi
if command -v python3 >/dev/null 2>&1; then
  target_real="$(python3 - "$HOME/.gemini" "$target" <<'PYEOF'
import errno, os, sys
gemini_root = os.path.realpath(sys.argv[1])
raw_target = sys.argv[2]
try:
    os.stat(raw_target)
except OSError as exc:
    if exc.errno == errno.ELOOP:
        sys.stderr.write("Symlink loop in customization path.\n")
        sys.exit(4)
    if exc.errno == errno.ENOENT:
        resolved = os.path.realpath(raw_target)
        if not resolved.startswith(gemini_root + os.sep):
            sys.stderr.write("Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed).\n")
            sys.exit(4)
        sys.exit(3)
resolved = os.path.realpath(raw_target)
if not resolved.startswith(gemini_root + os.sep):
    sys.stderr.write("Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed).\n")
    sys.exit(4)
if not os.path.isfile(resolved):
    sys.exit(3)
sys.stdout.write(resolved)
PYEOF
)" || exit $?
else
  gemini_real="$(cd -P -- "$HOME/.gemini" 2>/dev/null && pwd -P)" || {
    echo "Customization editing is restricted to files inside ~/.gemini/." >&2
    exit 4
  }
  if command -v realpath >/dev/null 2>&1; then
    target_real="$(realpath "$target" 2>/dev/null)" || {
      if [ -L "$target" ]; then
        echo "Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed)." >&2
        exit 4
      fi
      exit 3
    }
  elif command -v readlink >/dev/null 2>&1; then
    target_real="$(readlink -f "$target" 2>/dev/null)" || {
      if [ -L "$target" ]; then
        echo "Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed)." >&2
        exit 4
      fi
      exit 3
    }
  else
    if [ -L "$target" ]; then
      echo "Customization editing is restricted to files inside ~/.gemini/ (cannot verify symlink target without python3/realpath)." >&2
      exit 4
    fi
    tdir="${target%/*}"
    tbase="${target##*/}"
    rdir="$(cd -P -- "$tdir" 2>/dev/null && pwd -P)" || exit 3
    target_real="$rdir/$tbase"
  fi
  case "$target_real" in
    "$gemini_real"/*) ;;
    *)
      echo "Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed)." >&2
      exit 4
      ;;
  esac
  if [ ! -f "$target_real" ]; then exit 3; fi
fi
base64 < "$target_real"
"##;

const REMOTE_WRITE_CUSTOMIZATION_SCRIPT: &str = r##"
spec="$1"
data_dir="$2"
case "$spec" in
  "__MCP__")
    if [ -f "$HOME/.gemini/$data_dir/mcp_config.json" ] || [ -L "$HOME/.gemini/$data_dir/mcp_config.json" ]; then
      target="$HOME/.gemini/$data_dir/mcp_config.json"
    elif [ -f "$HOME/.gemini/config/mcp_config.json" ] || [ -L "$HOME/.gemini/config/mcp_config.json" ]; then
      target="$HOME/.gemini/config/mcp_config.json"
    else
      target="$HOME/.gemini/$data_dir/mcp_config.json"
    fi
    ;;
  "__GEMINI_MD__")
    if [ -f "$HOME/.gemini/config/GEMINI.md" ] || [ -L "$HOME/.gemini/config/GEMINI.md" ]; then
      target="$HOME/.gemini/config/GEMINI.md"
    elif [ -f "$HOME/.gemini/GEMINI.md" ] || [ -L "$HOME/.gemini/GEMINI.md" ]; then
      target="$HOME/.gemini/GEMINI.md"
    elif [ -d "$HOME/.gemini/config" ]; then
      target="$HOME/.gemini/config/GEMINI.md"
    else
      target="$HOME/.gemini/GEMINI.md"
    fi
    ;;
  "~/"*) target="$HOME/${spec#\~/}" ;;
  *) target="$spec" ;;
esac
if command -v python3 >/dev/null 2>&1; then
  target_real="$(python3 - "$HOME/.gemini" "$target" <<'PYEOF'
import errno, os, sys
gemini_root = os.path.realpath(sys.argv[1])
raw_target = sys.argv[2]
try:
    os.stat(raw_target)
except OSError as exc:
    if exc.errno == errno.ELOOP:
        sys.stderr.write("Symlink loop in customization path.\n")
        sys.exit(4)
resolved = os.path.realpath(raw_target)
if not resolved.startswith(gemini_root + os.sep):
    sys.stderr.write("Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed).\n")
    sys.exit(4)
sys.stdout.write(resolved)
PYEOF
)" || exit $?
else
  posix_resolve_with_tail() {
    _p="$1"
    _cur="$_p"
    _tail=""
    while [ ! -e "$_cur" ] && [ ! -L "$_cur" ]; do
      _base="${_cur##*/}"
      _parent="${_cur%/*}"
      if [ "$_parent" = "$_cur" ] || [ -z "$_parent" ]; then
        return 1
      fi
      if [ -n "$_tail" ]; then
        _tail="$_base/$_tail"
      else
        _tail="$_base"
      fi
      _cur="$_parent"
    done
    _rcur=""
    if command -v realpath >/dev/null 2>&1; then
      _rcur="$(realpath "$_cur" 2>/dev/null)" || return 1
    elif command -v readlink >/dev/null 2>&1; then
      _rcur="$(readlink -f "$_cur" 2>/dev/null)" || return 1
    else
      if [ -L "$_cur" ]; then
        return 1
      fi
      if [ -d "$_cur" ]; then
        _rcur="$(cd -P -- "$_cur" 2>/dev/null && pwd -P)" || return 1
      else
        _cdir="${_cur%/*}"
        _cbase="${_cur##*/}"
        _rdir="$(cd -P -- "$_cdir" 2>/dev/null && pwd -P)" || return 1
        _rcur="$_rdir/$_cbase"
      fi
    fi
    [ -n "$_rcur" ] || return 1
    if [ -L "$_rcur" ]; then
      return 1
    fi
    if [ -n "$_tail" ]; then
      printf '%s/%s' "$_rcur" "$_tail"
    else
      printf '%s' "$_rcur"
    fi
  }
  gemini_real="$(posix_resolve_with_tail "$HOME/.gemini")" || {
    echo "Customization editing is restricted to files inside ~/.gemini/." >&2
    exit 4
  }
  target_real="$(posix_resolve_with_tail "$target")" || {
    echo "Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed)." >&2
    exit 4
  }
  case "$target_real" in
    "$gemini_real"/*) ;;
    *)
      echo "Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed)." >&2
      exit 4
      ;;
  esac
fi
dir="$(dirname -- "$target_real")"
mkdir -p -- "$dir"
tmp="${target_real}.agd-tmp-$$"
if base64 -d > "$tmp" && mv -f -- "$tmp" "$target_real"; then
  printf '%s' "$target_real"
  exit 0
fi
rm -f -- "$tmp"
exit 1
"##;

fn validate_customization_rel_or_abs(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && !trimmed.contains('\0'),
        "Invalid customization path."
    );
    let normalized = trimmed.replace('\\', "/");
    ensure!(
        !normalized.split('/').any(|seg| seg == ".."),
        "Path traversal is not allowed in customization path."
    );
    let in_gemini = normalized == "mcp_config"
        || normalized == "gemini_md"
        || normalized.starts_with("~/.gemini/")
        || normalized.contains("/.gemini/");
    ensure!(
        in_gemini,
        "Customization editing is restricted to files inside ~/.gemini/."
    );
    Ok(trimmed.to_owned())
}

fn resolve_canonical_with_tail(path: &Path) -> Result<PathBuf> {
    let mut current = path.to_path_buf();
    for _ in 0..MAX_SYMLINK_HOPS {
        if let Ok(canon) = std::fs::canonicalize(&current) {
            return Ok(canon);
        }
        let mut ancestor = current.clone();
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        let found = loop {
            match std::fs::symlink_metadata(&ancestor) {
                Ok(meta) => break Some((ancestor, meta)),
                Err(_) => {
                    let Some(name) = ancestor.file_name().map(std::ffi::OsStr::to_os_string) else {
                        break None;
                    };
                    tail.push(name);
                    if !ancestor.pop() {
                        break None;
                    }
                }
            }
        };
        let Some((existing, meta)) = found else {
            bail!("Unable to resolve customization path: {}", path.display());
        };
        if meta.file_type().is_symlink() {
            let link_target = std::fs::read_link(&existing).with_context(|| {
                format!("Reading symlink target for {}", existing.display())
            })?;
            let mut resolved = if link_target.is_absolute() {
                link_target
            } else {
                existing
                    .parent()
                    .map(|p| p.join(&link_target))
                    .unwrap_or(link_target)
            };
            for seg in tail.into_iter().rev() {
                resolved.push(seg);
            }
            current = resolved;
            continue;
        }
        let mut canon = std::fs::canonicalize(&existing)
            .with_context(|| format!("Canonicalizing {}", existing.display()))?;
        for seg in tail.into_iter().rev() {
            canon.push(seg);
        }
        ensure!(
            !canon
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir)),
            "Path traversal is not allowed in customization path."
        );
        return Ok(canon);
    }
    bail!(
        "Symlink loop or excessive symlink depth in customization path: {}",
        path.display()
    )
}

fn confine_local_customization_path(home: &Path, candidate: &Path) -> Result<PathBuf> {
    let gemini_root = resolve_canonical_with_tail(&home.join(".gemini"))?;
    let resolved = resolve_canonical_with_tail(candidate)?;
    ensure!(
        resolved.starts_with(&gemini_root) && resolved != gemini_root,
        "Customization editing is restricted to files inside ~/.gemini/ (symlinks pointing outside ~/.gemini/ are not allowed)."
    );
    Ok(resolved)
}

fn resolve_local_customization_path(home: &Path, data_dir: &str, raw: &str) -> Result<PathBuf> {
    let valid = validate_customization_rel_or_abs(raw)?;
    let candidate = if valid == "mcp_config" {
        let primary = home.join(".gemini").join(data_dir).join("mcp_config.json");
        let fallback = home.join(".gemini").join("config").join("mcp_config.json");
        if primary.exists() || primary.symlink_metadata().is_ok() {
            primary
        } else if fallback.exists() || fallback.symlink_metadata().is_ok() {
            fallback
        } else {
            primary
        }
    } else if valid == "gemini_md" {
        let config_gemini = home.join(".gemini").join("config").join("GEMINI.md");
        let legacy_gemini = home.join(".gemini").join("GEMINI.md");
        if config_gemini.exists() || config_gemini.symlink_metadata().is_ok() {
            config_gemini
        } else if legacy_gemini.exists() || legacy_gemini.symlink_metadata().is_ok() {
            legacy_gemini
        } else if home.join(".gemini").join("config").is_dir() {
            config_gemini
        } else {
            legacy_gemini
        }
    } else if let Some(rest) = valid.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(valid)
    };
    confine_local_customization_path(home, &candidate)
}

fn remote_rel_or_abs_expr(data_dir: &str, raw: &str) -> Result<String> {
    let valid = validate_customization_rel_or_abs(raw)?;
    if valid == "mcp_config" {
        return Ok(format!("~/.gemini/{data_dir}/mcp_config.json"));
    }
    if valid == "gemini_md" {
        return Ok("~/.gemini/config/GEMINI.md".to_owned());
    }
    Ok(valid)
}

pub(crate) async fn read_customization_file_in_home(
    home: &Path,
    data_dir_name: &str,
    path: &str,
) -> Result<String> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let validated = validate_customization_rel_or_abs(path)?;
    let resolved = resolve_local_customization_path(home, &data_dir, &validated)?;
    if !fs::try_exists(&resolved).await.unwrap_or(false) {
        if validated == "mcp_config" {
            return Ok("{\n  \"mcpServers\": {}\n}\n".to_owned());
        }
        if validated == "gemini_md" {
            return Ok(String::new());
        }
        bail!("File does not exist: {}", resolved.display());
    }
    let meta = fs::metadata(&resolved).await?;
    ensure!(
        meta.is_file(),
        "Customization path is not a regular file: {}",
        resolved.display()
    );
    ensure!(
        meta.len() <= MAX_CONFIG_BYTES,
        "Customization file exceeds 4 MiB safety limit."
    );
    fs::read_to_string(&resolved)
        .await
        .with_context(|| format!("Reading {}", resolved.display()))
}

pub(crate) async fn write_customization_file_in_home(
    home: &Path,
    data_dir_name: &str,
    path: &str,
    content: &str,
) -> Result<String> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let validated = validate_customization_rel_or_abs(path)?;
    ensure!(
        content.len() as u64 <= MAX_CONFIG_BYTES,
        "Customization content exceeds 4 MiB safety limit."
    );
    if validated == "mcp_config" || validated.to_ascii_lowercase().ends_with(".json") {
        let _: Value =
            serde_json::from_str(content).context("JSON 语法校验失败，请检查括号与逗号")?;
    }
    let resolved = resolve_local_customization_path(home, &data_dir, &validated)?;
    write_atomic_local(&resolved, content).await?;
    Ok(resolved.to_string_lossy().into_owned())
}

pub async fn read_customization_file(
    target: &ResolvedTarget,
    data_dir_name: &str,
    path: &str,
) -> Result<String> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let validated = validate_customization_rel_or_abs(path)?;

    match &target.transport {
        TargetTransport::Local => {
            let home = std::env::home_dir().context("Could not find home directory")?;
            read_customization_file_in_home(&home, &data_dir, &validated).await
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let spec = remote_rel_or_abs_expr(&data_dir, &validated)?;
            let arg0 = if validated == "mcp_config" {
                "__MCP__".to_owned()
            } else if validated == "gemini_md" {
                "__GEMINI_MD__".to_owned()
            } else {
                spec
            };
            let (rc, out, err) = run_remote_shell(
                &target.transport,
                REMOTE_READ_CUSTOMIZATION_SCRIPT,
                &[arg0.as_str(), data_dir.as_str()],
                None,
                DIAG_TIMEOUT,
            )
            .await?;
            if rc == 3 {
                if validated == "mcp_config" {
                    return Ok("{\n  \"mcpServers\": {}\n}\n".to_owned());
                }
                if validated == "gemini_md" {
                    return Ok(String::new());
                }
                bail!("Remote file does not exist: {validated}");
            }
            if rc != 0 {
                bail!("Failed reading remote customization file: {}", err.trim());
            }
            let compact: String = out.chars().filter(|c| !c.is_whitespace()).collect();
            let bytes = STANDARD
                .decode(&compact)
                .context("Decoding remote customization file")?;
            ensure!(
                bytes.len() as u64 <= MAX_CONFIG_BYTES,
                "Customization file exceeds 4 MiB safety limit."
            );
            String::from_utf8(bytes).context("Customization file is not valid UTF-8")
        }
    }
}

pub async fn write_customization_file(
    target: &ResolvedTarget,
    data_dir_name: &str,
    path: &str,
    content: &str,
) -> Result<String> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let validated = validate_customization_rel_or_abs(path)?;
    ensure!(
        content.len() as u64 <= MAX_CONFIG_BYTES,
        "Customization content exceeds 4 MiB safety limit."
    );
    if validated == "mcp_config" || validated.to_ascii_lowercase().ends_with(".json") {
        let _: Value =
            serde_json::from_str(content).context("JSON 语法校验失败，请检查括号与逗号")?;
    }

    match &target.transport {
        TargetTransport::Local => {
            let home = std::env::home_dir().context("Could not find home directory")?;
            write_customization_file_in_home(&home, &data_dir, &validated, content).await
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let spec = remote_rel_or_abs_expr(&data_dir, &validated)?;
            let arg0 = if validated == "mcp_config" {
                "__MCP__".to_owned()
            } else if validated == "gemini_md" {
                "__GEMINI_MD__".to_owned()
            } else {
                spec
            };
            let encoded = STANDARD.encode(content.as_bytes());
            let (rc, out, err) = run_remote_shell(
                &target.transport,
                REMOTE_WRITE_CUSTOMIZATION_SCRIPT,
                &[arg0.as_str(), data_dir.as_str()],
                Some(encoded.as_bytes()),
                DIAG_TIMEOUT,
            )
            .await?;
            if rc != 0 {
                bail!("Failed writing remote customization file: {}", err.trim());
            }
            Ok(out.trim().to_owned())
        }
    }
}

fn validate_item_slug(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty()
            && trimmed.len() <= 64
            && !trimmed.starts_with('.')
            && !trimmed.contains("..")
            && trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')),
        "名称仅支持字母、数字、点、短横线和下划线（不超过 64 字符）。"
    );
    Ok(trimmed.to_owned())
}

pub async fn create_customization_item(
    target: &ResolvedTarget,
    data_dir_name: &str,
    kind: &str,
    name: &str,
    content: &str,
) -> Result<String> {
    let data_dir = validate_data_dir_name(data_dir_name)?;
    let slug = validate_item_slug(name)?;
    let stem = slug.strip_suffix(".md").unwrap_or(&slug);
    let rel_path = match kind.trim().to_ascii_lowercase().as_str() {
        "rule" => format!("~/.gemini/{data_dir}/rules/{stem}.md"),
        "workflow" => format!("~/.gemini/{data_dir}/workflows/{stem}.md"),
        "skill" => format!("~/.gemini/{data_dir}/skills/{stem}/SKILL.md"),
        other => bail!("Unsupported customization kind '{other}'."),
    };
    write_customization_file(target, &data_dir, &rel_path, content).await
}

pub async fn probe_mcp_server(
    target: &ResolvedTarget,
    command: &str,
    _args: &[String],
) -> Result<McpProbeResult> {
    let started = std::time::Instant::now();
    let cmd = command.trim();
    if cmd.is_empty() {
        return Ok(McpProbeResult {
            ok: false,
            resolved_path: String::new(),
            message: "未配置启动命令或服务地址".into(),
            latency_ms: 0,
            auth_requirement: None,
        });
    }

    if cmd.starts_with("http://") || cmd.starts_with("https://") {
        let is_loopback = url::Url::parse(cmd).ok().and_then(|u| u.host_str().map(str::to_owned)).is_some_and(|h| {
            let norm = h.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
            norm == "127.0.0.1" || norm == "localhost" || norm == "::1" || norm.ends_with(".localhost")
        });
        let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(6));
        if is_loopback {
            builder = builder.no_proxy();
        }
        let client = builder.build().context("Creating HTTP probe client")?;
        let resp = client.head(cmd).send().await;
        let latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        return match resp {
            Ok(r) => {
                let code = r.status().as_u16();
                Ok(McpProbeResult {
                    ok: code < 500,
                    resolved_path: cmd.to_owned(),
                    message: format_http_head_probe_message(code),
                    latency_ms,
                    auth_requirement: None,
                })
            }
            Err(err) => Ok(McpProbeResult {
                ok: false,
                resolved_path: cmd.to_owned(),
                message: format!("HTTP 端点不可达：{err}"),
                latency_ms,
                auth_requirement: None,
            }),
        };
    }

    match &target.transport {
        TargetTransport::Local => {
            let direct = Path::new(cmd);
            if direct.is_absolute() || cmd.contains('/') || cmd.contains('\\') {
                let exists = fs::try_exists(direct).await.unwrap_or(false);
                let latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                return Ok(McpProbeResult {
                    ok: exists,
                    resolved_path: if exists {
                        cmd.to_owned()
                    } else {
                        String::new()
                    },
                    message: if exists {
                        "可执行文件存在".into()
                    } else {
                        "未找到指定路径的可执行文件".into()
                    },
                    latency_ms,
                    auth_requirement: None,
                });
            }

            #[cfg(windows)]
            let lookup = hidden_command("where.exe").arg(cmd).output().await;
            #[cfg(not(windows))]
            let lookup = hidden_command("sh")
                .args(["-lc", "command -v -- \"$1\"", "sh", cmd])
                .output()
                .await;

            let latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
            match lookup {
                Ok(out) if out.status.success() => {
                    let first = String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .next()
                        .unwrap_or_default()
                        .trim()
                        .to_owned();
                    Ok(McpProbeResult {
                        ok: !first.is_empty(),
                        resolved_path: first.clone(),
                        message: if first.is_empty() {
                            "命令已响应但未返回路径".into()
                        } else {
                            "命令在 PATH 中可用".into()
                        },
                        latency_ms,
                        auth_requirement: None,
                    })
                }
                Ok(_) => Ok(McpProbeResult {
                    ok: false,
                    resolved_path: String::new(),
                    message: format!("本机 PATH 中未找到命令 '{cmd}'"),
                    latency_ms,
                    auth_requirement: None,
                }),
                Err(err) => Ok(McpProbeResult {
                    ok: false,
                    resolved_path: String::new(),
                    message: format!("探测命令失败：{err}"),
                    latency_ms,
                    auth_requirement: None,
                }),
            }
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
cmd="$1"
if [ -x "$cmd" ] || [ -f "$cmd" ]; then
  printf '%s' "$cmd"
  exit 0
fi
if resolved="$(command -v -- "$cmd" 2>/dev/null)"; then
  printf '%s' "$resolved"
  exit 0
fi
exit 1
"#;
            let (rc, out, _) = run_remote_shell(
                &target.transport,
                script,
                &[cmd],
                None,
                Duration::from_secs(10),
            )
            .await?;
            let latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
            let resolved = out.lines().next().unwrap_or_default().trim().to_owned();
            Ok(McpProbeResult {
                ok: rc == 0 && !resolved.is_empty(),
                resolved_path: resolved,
                message: if rc == 0 {
                    "远端命令可执行".into()
                } else {
                    format!("目标主机未找到命令 '{cmd}'")
                },
                latency_ms,
                auth_requirement: None,
            })
        }
    }
}

fn dir_size_sync(path: &Path) -> u64 {
    let Ok(meta) = std::fs::metadata(path) else {
        return 0;
    };
    if meta.is_file() {
        return meta.len();
    }
    let mut total = 0u64;
    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries.flatten() {
            total = total.saturating_add(dir_size_sync(&entry.path()));
        }
    }
    total
}

pub async fn get_storage_stats(
    app_data_dir: &Path,
    log_path: Option<&Path>,
) -> Result<StorageStats> {
    get_storage_stats_with_browser(app_data_dir, log_path, None).await
}

pub async fn get_storage_stats_with_browser(
    app_data_dir: &Path,
    log_path: Option<&Path>,
    browser_root: Option<&Path>,
) -> Result<StorageStats> {
    let dir = app_data_dir.to_path_buf();
    let log_owned = log_path.map(Path::to_path_buf);
    let browser_owned = browser_root.map(Path::to_path_buf);
    tokio::task::spawn_blocking(move || {
        let log_bytes = log_owned
            .as_deref()
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| m.len())
            .unwrap_or(0);
        let cache_bytes = std::fs::metadata(dir.join("conversations.json"))
            .map(|m| m.len())
            .unwrap_or(0);
        let snapshots_bytes = dir_size_sync(&dir.join("snapshots"));
        let browser_runtime_bytes = browser_owned
            .as_deref()
            .map(|b| dir_size_sync(&b.join("runtimes")))
            .unwrap_or(0);
        let browser_profile_bytes = browser_owned
            .as_deref()
            .map(|b| dir_size_sync(&b.join("profiles")))
            .unwrap_or(0);
        let total_bytes = log_bytes
            .saturating_add(cache_bytes)
            .saturating_add(snapshots_bytes)
            .saturating_add(browser_runtime_bytes)
            .saturating_add(browser_profile_bytes);
        StorageStats {
            log_path: log_owned
                .as_deref()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default(),
            log_bytes,
            cache_bytes,
            snapshots_bytes,
            browser_runtime_bytes,
            browser_profile_bytes,
            total_bytes,
        }
    })
    .await
    .context("get_storage_stats worker panicked")
}

pub async fn clear_app_caches(
    app_data_dir: &Path,
    log_path: Option<&Path>,
    clear_logs: bool,
    clear_conversation_cache: bool,
    clear_snapshots: bool,
) -> Result<CacheClearResult> {
    let before = get_storage_stats(app_data_dir, log_path).await?;
    let dir = app_data_dir.to_path_buf();
    let log_owned = log_path.map(Path::to_path_buf);
    tokio::task::spawn_blocking(move || -> Result<()> {
        if clear_logs
            && let Some(lp) = log_owned.as_deref()
            && lp.exists()
        {
            let _ = std::fs::write(lp, b"");
        }
        if clear_conversation_cache {
            let cache_file = dir.join("conversations.json");
            if cache_file.exists() {
                let _ = std::fs::remove_file(&cache_file);
            }
        }
        if clear_snapshots {
            let snap_dir = dir.join("snapshots");
            if snap_dir.exists() {
                let _ = std::fs::remove_dir_all(&snap_dir);
            }
        }
        Ok(())
    })
    .await
    .context("clear_app_caches worker panicked")??;

    let after = get_storage_stats(app_data_dir, log_path).await?;
    let cleared_bytes = before.total_bytes.saturating_sub(after.total_bytes);
    Ok(CacheClearResult {
        cleared_bytes,
        stats: after,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_data_dir_name_against_traversal() {
        assert_eq!(validate_data_dir_name("").unwrap(), "antigravity");
        assert_eq!(
            validate_data_dir_name("antigravity-desktop").unwrap(),
            "antigravity-desktop"
        );
        for bad in ["../etc", "a/b", r"a\b", ".hidden", "has space", "bad\nname"] {
            assert!(validate_data_dir_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn toggle_mcp_server_preserves_all_other_fields() {
        let original = r#"{
  "customTopLevel": { "keep": true },
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      "env": { "LOG_LEVEL": "debug" },
      "timeoutMs": 30000
    },
    "other": {
      "serverUrl": "https://example.com/mcp",
      "disabled": true
    }
  }
}"#;
        let disabled = toggle_mcp_server_in_json(original, "filesystem", false)
            .unwrap()
            .unwrap();
        let parsed: Value = serde_json::from_str(&disabled).unwrap();
        assert_eq!(parsed["customTopLevel"]["keep"], true);
        assert_eq!(parsed["mcpServers"]["filesystem"]["disabled"], true);
        assert_eq!(parsed["mcpServers"]["filesystem"]["command"], "npx");
        assert_eq!(
            parsed["mcpServers"]["filesystem"]["env"]["LOG_LEVEL"],
            "debug"
        );
        assert_eq!(parsed["mcpServers"]["filesystem"]["timeoutMs"], 30000);
        assert_eq!(parsed["mcpServers"]["other"]["disabled"], true);
        assert_eq!(
            parsed["mcpServers"]["other"]["serverUrl"],
            "https://example.com/mcp"
        );

        let re_enabled = toggle_mcp_server_in_json(&disabled, "filesystem", true)
            .unwrap()
            .unwrap();
        let parsed2: Value = serde_json::from_str(&re_enabled).unwrap();
        assert_eq!(parsed2["mcpServers"]["filesystem"]["disabled"], false);
        assert_eq!(
            parsed2["mcpServers"]["filesystem"]["args"][1],
            "@modelcontextprotocol/server-filesystem"
        );

        assert!(
            toggle_mcp_server_in_json(original, "nonexistent", false)
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn lists_customizations_and_toggles_mcp_from_home() {
        let home = std::env::temp_dir().join(format!("agd-diag-home-{}", Uuid::new_v4()));
        let app_dir = home.join(".gemini/antigravity");
        let cfg_dir = home.join(".gemini/config");
        std::fs::create_dir_all(app_dir.join("skills/my-skill")).unwrap();
        std::fs::create_dir_all(app_dir.join("rules")).unwrap();
        std::fs::create_dir_all(app_dir.join("workflows")).unwrap();
        std::fs::create_dir_all(cfg_dir.join("plugins/fast-tools")).unwrap();

        std::fs::write(
            app_dir.join("mcp_config.json"),
            r#"{"mcpServers":{"alpha":{"command":"node","args":["srv.js"],"env":{"A":"1"}}}}"#,
        )
        .unwrap();
        std::fs::write(
            cfg_dir.join("mcp_config.json"),
            r#"{"mcpServers":{"alpha":{"command":"ignored-dup"},"beta":{"serverUrl":"https://beta.local","disabled":true}}}"#,
        )
        .unwrap();
        std::fs::write(
            app_dir.join("skills/my-skill/SKILL.md"),
            "---\nname: My Skill\ndescription: Helps build code cleanly\n---\n# Body\n",
        )
        .unwrap();
        std::fs::write(app_dir.join("rules/style.md"), "# Always write tests\n").unwrap();
        std::fs::write(
            app_dir.join("workflows/deploy.md"),
            "---\ndescription: Deploy workflow\n---\nRun checks\n",
        )
        .unwrap();
        std::fs::write(
            cfg_dir.join("plugins/fast-tools/plugin.json"),
            r#"{"name":"fast-tools","description":"Fast search plugin"}"#,
        )
        .unwrap();

        let inv = list_customizations_from_home(&home, "antigravity").unwrap();
        assert_eq!(inv.mcp_servers.len(), 2);
        assert_eq!(inv.mcp_servers[0].name, "alpha");
        assert_eq!(inv.mcp_servers[0].command, "node");
        assert!(inv.mcp_servers[0].enabled);
        assert_eq!(inv.mcp_servers[1].name, "beta");
        assert!(!inv.mcp_servers[1].enabled);

        assert_eq!(inv.skills.len(), 1);
        assert_eq!(inv.skills[0].name, "My Skill");
        assert_eq!(inv.skills[0].description, "Helps build code cleanly");
        assert_eq!(inv.rules.len(), 1);
        assert_eq!(inv.workflows.len(), 1);
        assert_eq!(inv.plugins.len(), 1);
        assert_eq!(inv.plugins[0].name, "fast-tools");

        // Toggle alpha (in app_dir) and beta (in config_dir)
        toggle_mcp_server_in_home(&home, "antigravity", "alpha", false)
            .await
            .unwrap();
        toggle_mcp_server_in_home(&home, "antigravity", "beta", true)
            .await
            .unwrap();

        let inv2 = list_customizations_from_home(&home, "antigravity").unwrap();
        assert!(!inv2.mcp_servers[0].enabled);
        assert!(inv2.mcp_servers[1].enabled);
        // Ensure env was preserved in alpha
        let raw_alpha = std::fs::read_to_string(app_dir.join("mcp_config.json")).unwrap();
        assert!(raw_alpha.contains("\"A\": \"1\""));

        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn lists_config_dir_customizations_and_follows_symlinks_with_dedup() {
        let home = std::env::temp_dir().join(format!("agd-diag-cfg-{}", Uuid::new_v4()));
        let cfg_dir = home.join(".gemini/config");
        let app_dir = home.join(".gemini/antigravity");
        std::fs::create_dir_all(cfg_dir.join("skills/config-skill")).unwrap();
        std::fs::create_dir_all(cfg_dir.join("global_skills/config-global-skill")).unwrap();
        std::fs::create_dir_all(cfg_dir.join("rules")).unwrap();
        std::fs::create_dir_all(cfg_dir.join("workflows")).unwrap();
        std::fs::create_dir_all(cfg_dir.join("global_workflows")).unwrap();
        std::fs::create_dir_all(app_dir.join("skills")).unwrap();

        std::fs::write(
            cfg_dir.join("skills/config-skill/SKILL.md"),
            "---\nname: Config Skill\ndescription: Loaded from ~/.gemini/config/skills\n---\n",
        )
        .unwrap();
        std::fs::write(
            cfg_dir.join("global_skills/config-global-skill/SKILL.md"),
            "---\nname: Config Global Skill\ndescription: Loaded from ~/.gemini/config/global_skills\n---\n",
        )
        .unwrap();
        std::fs::write(cfg_dir.join("rules/team.md"), "# Team rules\n").unwrap();
        std::fs::write(cfg_dir.join("AGENTS.md"), "# Global agents guide\n").unwrap();
        std::fs::write(cfg_dir.join("workflows/ship.md"), "# Ship workflow\n").unwrap();
        std::fs::write(
            cfg_dir.join("global_workflows/release.md"),
            "# Release workflow\n",
        )
        .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let library = home.join("library");
            std::fs::create_dir_all(library.join("linked-skill")).unwrap();
            std::fs::write(
                library.join("linked-skill/SKILL.md"),
                "---\nname: Linked Skill\ndescription: Symlinked skill directory\n---\n",
            )
            .unwrap();
            std::fs::create_dir_all(library.join("linked-plugin")).unwrap();
            std::fs::write(
                library.join("linked-plugin/plugin.json"),
                r#"{"name":"linked-plugin","description":"Symlinked plugin"}"#,
            )
            .unwrap();
            std::fs::create_dir_all(cfg_dir.join("plugins")).unwrap();
            std::fs::create_dir_all(home.join(".gemini/skills")).unwrap();

            // Valid symlink in config/skills and duplicate symlink to the same target in app_dir/skills
            symlink(
                library.join("linked-skill"),
                cfg_dir.join("skills/linked-skill"),
            )
            .unwrap();
            symlink(
                library.join("linked-skill"),
                app_dir.join("skills/linked-skill"),
            )
            .unwrap();
            // Broken symlink should be ignored cleanly
            symlink(
                home.join(".agents/skills/missing-skill"),
                home.join(".gemini/skills/missing-skill"),
            )
            .unwrap();
            // Symlinked plugin directory
            symlink(
                library.join("linked-plugin"),
                cfg_dir.join("plugins/linked-plugin"),
            )
            .unwrap();
        }

        let inv = list_customizations_from_home(&home, "antigravity").unwrap();
        let skill_names: Vec<&str> = inv.skills.iter().map(|s| s.name.as_str()).collect();
        assert!(
            skill_names.contains(&"Config Skill"),
            "missing ~/.gemini/config/skills item: {skill_names:?}"
        );
        assert!(
            skill_names.contains(&"Config Global Skill"),
            "missing ~/.gemini/config/global_skills item: {skill_names:?}"
        );

        #[cfg(unix)]
        {
            assert_eq!(
                inv.skills
                    .iter()
                    .filter(|s| s.name == "Linked Skill")
                    .count(),
                1,
                "symlinked skill should be discovered once and deduplicated: {skill_names:?}"
            );
            let linked = inv
                .skills
                .iter()
                .find(|s| s.name == "Linked Skill")
                .unwrap();
            assert!(
                linked
                    .path
                    .contains("/.gemini/config/skills/linked-skill/SKILL.md"),
                "expected logical ~/.gemini/config path for editor validation, got: {}",
                linked.path
            );
            assert!(validate_customization_rel_or_abs(&linked.path).is_ok());
            assert!(
                resolve_local_customization_path(&home, "antigravity", &linked.path).is_err(),
                "symlink pointing outside ~/.gemini/ should be discovered but rejected by editor path confinement"
            );
            assert!(
                !skill_names.contains(&"missing-skill"),
                "broken symlink should be ignored: {skill_names:?}"
            );
            assert_eq!(inv.plugins.len(), 1);
            assert_eq!(inv.plugins[0].name, "linked-plugin");
        }

        let rule_names: Vec<&str> = inv.rules.iter().map(|r| r.name.as_str()).collect();
        assert!(
            rule_names.contains(&"team"),
            "missing ~/.gemini/config/rules item: {rule_names:?}"
        );
        assert!(
            rule_names.contains(&"AGENTS.md"),
            "missing ~/.gemini/config/AGENTS.md: {rule_names:?}"
        );

        let wf_names: Vec<&str> = inv.workflows.iter().map(|w| w.name.as_str()).collect();
        assert!(
            wf_names.contains(&"ship"),
            "missing ~/.gemini/config/workflows item: {wf_names:?}"
        );
        assert!(
            wf_names.contains(&"release"),
            "missing ~/.gemini/config/global_workflows item: {wf_names:?}"
        );

        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn detects_orphan_conversations_local_and_remote() {
        let dir = std::env::temp_dir().join(format!("agd-orphan-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("known-1.pb"), b"abc").unwrap();
        std::fs::write(dir.join("orphan-a.pb"), b"12345").unwrap();
        std::fs::write(dir.join("orphan-b.db"), b"123456789").unwrap();
        std::fs::write(dir.join("orphan-b.db-wal"), b"ignore").unwrap();
        std::fs::write(dir.join("readme.txt"), b"ignore").unwrap();

        let found = scan_orphan_conversations_in_dir(&dir, &["known-1".into()]).unwrap();
        assert_eq!(found.len(), 2);
        let ids: HashSet<&str> = found.iter().map(|o| o.cascade_id.as_str()).collect();
        assert!(ids.contains("orphan-a"));
        assert!(ids.contains("orphan-b"));
        assert!(!ids.contains("known-1"));

        let remote_raw = "SUBAGENT\tsub-worker-1\n\
                          1024\t1700000000\t/home/u/.gemini/antigravity/conversations/r1.pb\n\
                          4096\t1700000150\t/home/u/.gemini/antigravity/conversations/sub-worker-1.db\n\
                          2048\t1700000100\t/home/u/.gemini/antigravity/conversations/r2.db\n\
                          512\t1700000200\t/home/u/.gemini/antigravity/conversations/known.pb\n";
        let remote = parse_remote_orphan_lines(remote_raw, &["known".into()]);
        assert_eq!(remote.len(), 2);
        assert_eq!(remote[0].cascade_id, "r2");
        assert_eq!(remote[0].size_bytes, 2048);
        assert_eq!(remote[1].cascade_id, "r1");

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn reads_children_from_a_live_wal_summary_and_propagates_sql_errors() {
        use std::process::Stdio;
        use tokio::io::{AsyncBufReadExt, BufReader};

        let Ok(available) = hidden_command("python3")
            .args(["-c", "import sqlite3"])
            .output()
            .await
        else {
            return;
        };
        if !available.status.success() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("agd-wal-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db = dir.join("conversation_summaries.db");
        let mut writer = hidden_command("python3")
            .args(["-c", r#"
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("PRAGMA journal_mode = WAL")
c.execute("CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)")
c.execute("INSERT INTO conversation_summaries VALUES ('child', 'parent', 1), ('parent', '', 0)")
c.commit()
print("ready", flush=True)
sys.stdin.read()
"#])
            .arg(&db)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut stdout = BufReader::new(writer.stdout.take().unwrap()).lines();
        assert_eq!(stdout.next_line().await.unwrap().as_deref(), Some("ready"));
        let tables = query_local_summary_db(&db, SUMMARY_TABLES_QUERY)
            .await
            .unwrap()
            .unwrap();
        let sql = subagent_query(&tables).unwrap();
        let ids = query_local_summary_db(&db, &sql).await.unwrap().unwrap();
        assert_eq!(ids.trim(), "child");
        assert!(
            query_local_summary_db(&db, "SELECT id FROM missing_table")
                .await
                .is_err()
        );
        assert!(subagent_query("unrecognized_table").is_err());
        drop(writer.stdin.take());
        assert!(writer.wait().await.unwrap().success());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn writes_daily_snapshot_and_reads_log_tail() {
        let dir = std::env::temp_dir().join(format!("agd-snap-log-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let snap = snapshot_conversation_index(
            &dir,
            "wsl:Ubuntu-24.04",
            &["c1".into(), "c2".into(), "c1".into(), "".into()],
        )
        .await
        .unwrap();
        assert_eq!(snap.count, 2);
        assert!(snap.snapshot_path.contains("snapshots"));
        assert!(snap.snapshot_path.ends_with("_wsl_Ubuntu-24.04.json"));
        let snap_text = std::fs::read_to_string(&snap.snapshot_path).unwrap();
        let snap_json: Value = serde_json::from_str(&snap_text).unwrap();
        assert_eq!(snap_json["count"], 2);
        assert_eq!(snap_json["cascadeIds"], json!(["c1", "c2"]));

        // Missing log returns empty string cleanly
        let missing = read_app_log_tail(&dir.join("missing.log"), 50)
            .await
            .unwrap();
        assert_eq!(missing, "");

        let log_file = dir.join("app.log");
        let content: String = (1..=100).map(|i| format!("line-{i}\n")).collect();
        std::fs::write(&log_file, content).unwrap();
        let tail = read_app_log_tail(&log_file, 3).await.unwrap();
        assert_eq!(tail, "line-98\nline-99\nline-100");

        let zero = read_app_log_tail(&log_file, 0).await.unwrap();
        assert_eq!(zero, "");

        let snap_val = serde_json::to_value(&snap).unwrap();
        assert!(snap_val.get("snapshotPath").is_some());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn parses_remote_customization_fallback_and_camel_case_json() {
        let mcp_b64 =
            STANDARD.encode(r#"{"mcpServers":{"docs":{"command":"node","args":["mcp.js"]}}}"#);
        let fallback = format!(
            "MCP_FILE:/home/u/.gemini/antigravity/mcp_config.json\n{mcp_b64}\n\
             ITEM:skill\t/home/u/.gemini/skills/refactor\n\
             ITEM:rule\t/home/u/.gemini/rules/coding.md.disabled\n\
             ITEM:workflow\t/home/u/.gemini/workflows/release.md\n\
             ITEM:plugin\t/home/u/.gemini/config/plugins/fast-search\n"
        );
        let inv = parse_remote_customization_fallback(&fallback);
        assert_eq!(inv.mcp_servers.len(), 1);
        assert_eq!(inv.mcp_servers[0].name, "docs");
        assert_eq!(inv.skills.len(), 1);
        assert_eq!(inv.rules.len(), 1);
        assert!(!inv.rules[0].enabled);
        assert_eq!(inv.workflows.len(), 1);
        assert_eq!(inv.plugins.len(), 1);

        let val = serde_json::to_value(&inv).unwrap();
        assert!(val.get("mcpServers").is_some());
        assert!(val["mcpServers"][0].get("sourcePath").is_some());
        assert!(val["mcpServers"][0].get("statusNote").is_some());

        let fallback2 = "ITEM:rule\t/home/u/.gemini/config/GEMINI.md\n\
                         ITEM:rule\t/home/u/.gemini/config/AGENTS.md\n\
                         ITEM:rule\t/home/u/.gemini/config/AGENTS.md\n\
                         ITEM:rule\t/home/u/.gemini/config/rules/STYLE.MD.DISABLED\n";
        let inv2 = parse_remote_customization_fallback(fallback2);
        let rule_names: Vec<&str> = inv2.rules.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(rule_names, vec!["GEMINI.md", "AGENTS.md", "STYLE"]);
        assert!(!inv2.rules[2].enabled);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_customization_script_scans_config_dir_and_deduplicates_symlinks() {
        use std::os::unix::fs::symlink;

        let Ok(py_check) = hidden_command("python3").arg("--version").output().await else {
            return;
        };
        if !py_check.status.success() {
            return;
        }

        let home = std::env::temp_dir().join(format!("agd-diag-remote-{}", Uuid::new_v4()));
        let cfg_dir = home.join(".gemini/config");
        let app_dir = home.join(".gemini/antigravity");
        let library = home.join("library");
        std::fs::create_dir_all(cfg_dir.join("skills/config-skill")).unwrap();
        std::fs::create_dir_all(cfg_dir.join("rules")).unwrap();
        std::fs::create_dir_all(cfg_dir.join("workflows")).unwrap();
        std::fs::create_dir_all(app_dir.join("skills")).unwrap();
        std::fs::create_dir_all(library.join("linked-skill")).unwrap();

        std::fs::write(
            cfg_dir.join("skills/config-skill/SKILL.md"),
            "---\nname: Remote Config Skill\ndescription: From config dir\n---\n",
        )
        .unwrap();
        std::fs::write(
            library.join("linked-skill/SKILL.md"),
            "---\nname: Remote Linked Skill\ndescription: Symlinked skill\n---\n",
        )
        .unwrap();
        std::fs::write(cfg_dir.join("rules/remote-rule.md"), "# Remote rule\n").unwrap();
        std::fs::write(cfg_dir.join("AGENTS.md"), "# Remote agents\n").unwrap();
        std::fs::write(cfg_dir.join("workflows/deploy.md"), "# Remote workflow\n").unwrap();

        symlink(
            library.join("linked-skill"),
            cfg_dir.join("skills/linked-skill"),
        )
        .unwrap();
        symlink(
            library.join("linked-skill"),
            app_dir.join("skills/linked-skill"),
        )
        .unwrap();

        let output = hidden_command("sh")
            .args(["-c", REMOTE_CUSTOMIZATIONS_SCRIPT, "sh", "antigravity"])
            .env("HOME", &home)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "remote script failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).unwrap();
        let inv: CustomizationInventory = serde_json::from_str(stdout.trim()).unwrap();

        let skill_names: Vec<&str> = inv.skills.iter().map(|s| s.name.as_str()).collect();
        assert!(skill_names.contains(&"Remote Config Skill"));
        assert_eq!(
            inv.skills
                .iter()
                .filter(|s| s.name == "Remote Linked Skill")
                .count(),
            1,
            "remote script should deduplicate symlinked skills: {skill_names:?}"
        );
        let rule_names: Vec<&str> = inv.rules.iter().map(|r| r.name.as_str()).collect();
        assert!(rule_names.contains(&"remote-rule"));
        assert!(rule_names.contains(&"AGENTS.md"));
        let wf_names: Vec<&str> = inv.workflows.iter().map(|w| w.name.as_str()).collect();
        assert!(wf_names.contains(&"deploy"));

        // Also exercise the POSIX shell fallback path when python3 is absent from PATH.
        // Use an empty temporary bin directory instead of `/bin`, because on usr-merged Linux
        // distros `/bin` symlinks to `/usr/bin` where `python3` is installed.
        let empty_bin = home.join("_no_python_bin");
        std::fs::create_dir_all(&empty_bin).unwrap();
        let fallback_out = hidden_command("/bin/sh")
            .args(["-c", REMOTE_CUSTOMIZATIONS_SCRIPT, "sh", "antigravity"])
            .env("HOME", &home)
            .env("PATH", &empty_bin)
            .output()
            .await
            .unwrap();
        assert!(
            fallback_out.status.success(),
            "POSIX fallback failed: {}",
            String::from_utf8_lossy(&fallback_out.stderr)
        );
        let fallback_stdout = String::from_utf8(fallback_out.stdout).unwrap();
        let fallback_body = fallback_stdout
            .strip_prefix("AGD_FALLBACK\n")
            .expect("expected AGD_FALLBACK header when python3 is unavailable");
        let fallback_inv = parse_remote_customization_fallback(fallback_body);
        let fb_config_skill = fallback_inv
            .skills
            .iter()
            .find(|s| s.name == "config-skill")
            .expect("expected config-skill in POSIX fallback");
        assert!(
            fb_config_skill.path.ends_with("/config-skill/SKILL.md"),
            "POSIX fallback should resolve SKILL.md path for editable skills, got: {}",
            fb_config_skill.path
        );
        assert_eq!(
            fallback_inv
                .skills
                .iter()
                .filter(|s| s.name == "linked-skill")
                .count(),
            1,
            "POSIX fallback should deduplicate symlinked skills: {:?}",
            fallback_inv.skills
        );
        assert!(fallback_inv.rules.iter().any(|r| r.name == "AGENTS.md"));
        assert!(fallback_inv.workflows.iter().any(|w| w.name == "deploy"));

        std::fs::remove_dir_all(home).unwrap();
    }

    #[tokio::test]
    async fn customization_editor_enforces_symlink_boundary_preserves_internal_symlinks_and_prefers_config_gemini_md() {
        let home = std::env::temp_dir().join(format!("agd-diag-sec-{}", Uuid::new_v4()));
        let cfg_dir = home.join(".gemini/config");
        let app_dir = home.join(".gemini/antigravity");
        let ssh_dir = home.join(".ssh");
        std::fs::create_dir_all(cfg_dir.join("rules")).unwrap();
        std::fs::create_dir_all(app_dir.join("rules")).unwrap();
        std::fs::create_dir_all(&ssh_dir).unwrap();

        std::fs::write(ssh_dir.join("id_rsa"), "PRIVATE_KEY_DATA").unwrap();
        std::fs::write(app_dir.join("rules/shared.md"), "# Original\n").unwrap();
        std::fs::write(home.join(".gemini/GEMINI.md"), "# Legacy GEMINI\n").unwrap();

        // gemini_md falls back to ~/.gemini/GEMINI.md when config/GEMINI.md is absent
        let legacy = read_customization_file_in_home(&home, "antigravity", "gemini_md")
            .await
            .unwrap();
        assert_eq!(legacy, "# Legacy GEMINI\n");

        // When ~/.gemini/config/GEMINI.md exists, gemini_md prefers it over legacy ~/.gemini/GEMINI.md
        std::fs::write(cfg_dir.join("GEMINI.md"), "# Config GEMINI\n").unwrap();
        let preferred = read_customization_file_in_home(&home, "antigravity", "gemini_md")
            .await
            .unwrap();
        assert_eq!(preferred, "# Config GEMINI\n");
        let written_gemini =
            write_customization_file_in_home(&home, "antigravity", "gemini_md", "# Updated Config\n")
                .await
                .unwrap();
        assert!(written_gemini.replace('\\', "/").ends_with("/.gemini/config/GEMINI.md"));
        assert_eq!(
            std::fs::read_to_string(cfg_dir.join("GEMINI.md")).unwrap(),
            "# Updated Config\n"
        );
        assert_eq!(
            std::fs::read_to_string(home.join(".gemini/GEMINI.md")).unwrap(),
            "# Legacy GEMINI\n"
        );

        // External absolute path merely containing `/.gemini/` outside home must be rejected
        let fake_outside = std::env::temp_dir()
            .join(format!("agd-outside-{}", Uuid::new_v4()))
            .join(".gemini/rules/evil.md");
        assert!(
            resolve_local_customization_path(
                &home,
                "antigravity",
                &fake_outside.to_string_lossy()
            )
            .is_err()
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            // External symlink pointing to ~/.ssh/id_rsa must be rejected for both read and write
            let evil_link = cfg_dir.join("rules/secret.md");
            symlink(ssh_dir.join("id_rsa"), &evil_link).unwrap();
            assert!(
                read_customization_file_in_home(&home, "antigravity", &evil_link.to_string_lossy())
                    .await
                    .is_err()
            );
            assert!(
                write_customization_file_in_home(
                    &home,
                    "antigravity",
                    &evil_link.to_string_lossy(),
                    "OVERWRITTEN"
                )
                .await
                .is_err()
            );
            assert_eq!(
                std::fs::read_to_string(ssh_dir.join("id_rsa")).unwrap(),
                "PRIVATE_KEY_DATA"
            );

            // Dangling symlink pointing outside ~/.gemini/ must be rejected on write
            let dangling_evil = cfg_dir.join("rules/dangling.md");
            symlink(ssh_dir.join("authorized_keys"), &dangling_evil).unwrap();
            assert!(
                write_customization_file_in_home(
                    &home,
                    "antigravity",
                    &dangling_evil.to_string_lossy(),
                    "ssh-rsa evil"
                )
                .await
                .is_err()
            );
            assert!(!ssh_dir.join("authorized_keys").exists());

            // Allowed symlink inside ~/.gemini/ can be read and edited without clobbering the symlink
            let internal_link = cfg_dir.join("rules/shared.md");
            symlink(app_dir.join("rules/shared.md"), &internal_link).unwrap();
            let content = read_customization_file_in_home(
                &home,
                "antigravity",
                &internal_link.to_string_lossy(),
            )
            .await
            .unwrap();
            assert_eq!(content, "# Original\n");
            write_customization_file_in_home(
                &home,
                "antigravity",
                &internal_link.to_string_lossy(),
                "# Updated via symlink\n",
            )
            .await
            .unwrap();
            assert!(
                std::fs::symlink_metadata(&internal_link)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "writing through an allowed symlink inside ~/.gemini/ must not clobber the symlink"
            );
            assert_eq!(
                std::fs::read_to_string(app_dir.join("rules/shared.md")).unwrap(),
                "# Updated via symlink\n"
            );

            // Remote scripts must enforce the same symlink boundary and preserve internal symlinks
            let remote_evil_read = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_READ_CUSTOMIZATION_SCRIPT,
                    "sh",
                    "~/.gemini/config/rules/secret.md",
                    "antigravity",
                ])
                .env("HOME", &home)
                .output()
                .await
                .unwrap();
            assert!(
                !remote_evil_read.status.success(),
                "remote read should reject symlink pointing to ~/.ssh/id_rsa"
            );

            let remote_evil_write = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_WRITE_CUSTOMIZATION_SCRIPT,
                    "sh",
                    "~/.gemini/config/rules/dangling.md",
                    "antigravity",
                ])
                .env("HOME", &home)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            {
                use tokio::io::AsyncWriteExt;
                let mut child = remote_evil_write;
                if let Some(mut stdin) = child.stdin.take() {
                    stdin
                        .write_all(STANDARD.encode("ssh-rsa evil").as_bytes())
                        .await
                        .unwrap();
                }
                let out = child.wait_with_output().await.unwrap();
                assert!(
                    !out.status.success(),
                    "remote write should reject dangling symlink outside ~/.gemini/"
                );
                assert!(!ssh_dir.join("authorized_keys").exists());
            }

            let mut remote_ok_write = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_WRITE_CUSTOMIZATION_SCRIPT,
                    "sh",
                    "~/.gemini/config/rules/shared.md",
                    "antigravity",
                ])
                .env("HOME", &home)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            {
                use tokio::io::AsyncWriteExt;
                if let Some(mut stdin) = remote_ok_write.stdin.take() {
                    stdin
                        .write_all(STANDARD.encode("# Remote preserved\n").as_bytes())
                        .await
                        .unwrap();
                }
                let out = remote_ok_write.wait_with_output().await.unwrap();
                assert!(
                    out.status.success(),
                    "remote write through internal symlink failed: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
                assert!(
                    std::fs::symlink_metadata(&internal_link)
                        .unwrap()
                        .file_type()
                        .is_symlink(),
                    "remote write must preserve internal symlink"
                );
                assert_eq!(
                    std::fs::read_to_string(app_dir.join("rules/shared.md")).unwrap(),
                    "# Remote preserved\n"
                );
            }

            // Remote __GEMINI_MD__ shortcut should prefer ~/.gemini/config/GEMINI.md
            let remote_gemini = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_READ_CUSTOMIZATION_SCRIPT,
                    "sh",
                    "__GEMINI_MD__",
                    "antigravity",
                ])
                .env("HOME", &home)
                .output()
                .await
                .unwrap();
            assert!(remote_gemini.status.success());
            let decoded_gemini = String::from_utf8(
                STANDARD
                    .decode(
                        String::from_utf8(remote_gemini.stdout)
                            .unwrap()
                            .chars()
                            .filter(|c| !c.is_whitespace())
                            .collect::<String>(),
                    )
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(decoded_gemini, "# Updated Config\n");

            // Also verify remote read/write symlink boundary on the POSIX fallback (no python3 in PATH)
            let posix_bin = home.join("_posix_only_bin");
            std::fs::create_dir_all(&posix_bin).unwrap();
            for tool in ["base64", "dirname", "mkdir", "mv", "rm", "realpath"] {
                for dir in ["/usr/bin", "/bin"] {
                    let candidate = Path::new(dir).join(tool);
                    if candidate.exists() {
                        let _ = symlink(&candidate, posix_bin.join(tool));
                        break;
                    }
                }
            }
            let posix_evil_read = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_READ_CUSTOMIZATION_SCRIPT,
                    "sh",
                    "~/.gemini/config/rules/secret.md",
                    "antigravity",
                ])
                .env("HOME", &home)
                .env("PATH", &posix_bin)
                .output()
                .await
                .unwrap();
            assert!(
                !posix_evil_read.status.success(),
                "POSIX fallback read must reject symlink pointing to ~/.ssh/id_rsa"
            );
            let mut posix_ok_write = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_WRITE_CUSTOMIZATION_SCRIPT,
                    "sh",
                    "~/.gemini/config/rules/shared.md",
                    "antigravity",
                ])
                .env("HOME", &home)
                .env("PATH", &posix_bin)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            {
                use tokio::io::AsyncWriteExt;
                if let Some(mut stdin) = posix_ok_write.stdin.take() {
                    stdin
                        .write_all(STANDARD.encode("# POSIX preserved\n").as_bytes())
                        .await
                        .unwrap();
                }
                let out = posix_ok_write.wait_with_output().await.unwrap();
                assert!(
                    out.status.success(),
                    "POSIX fallback write through internal symlink failed: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
                assert!(
                    std::fs::symlink_metadata(&internal_link)
                        .unwrap()
                        .file_type()
                        .is_symlink(),
                    "POSIX fallback write must preserve internal symlink"
                );
                assert_eq!(
                    std::fs::read_to_string(app_dir.join("rules/shared.md")).unwrap(),
                    "# POSIX preserved\n"
                );
            }

            // POSIX fallback must reject both file symlink loops and directory symlink loops without clobbering
            let file_loop_a = cfg_dir.join("rules/loop_a.md");
            let file_loop_b = cfg_dir.join("rules/loop_b.md");
            symlink(&file_loop_b, &file_loop_a).unwrap();
            symlink(&file_loop_a, &file_loop_b).unwrap();

            let dir_loop_a = cfg_dir.join("rules/loop_dir_a");
            let dir_loop_b = cfg_dir.join("rules/loop_dir_b");
            symlink(&dir_loop_b, &dir_loop_a).unwrap();
            symlink(&dir_loop_a, &dir_loop_b).unwrap();

            for loop_spec in [
                "~/.gemini/config/rules/loop_a.md",
                "~/.gemini/config/rules/loop_dir_a/new.md",
            ] {
                let mut posix_loop_write = hidden_command("/bin/sh")
                    .args([
                        "-c",
                        REMOTE_WRITE_CUSTOMIZATION_SCRIPT,
                        "sh",
                        loop_spec,
                        "antigravity",
                    ])
                    .env("HOME", &home)
                    .env("PATH", &posix_bin)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                    .unwrap();
                {
                    use tokio::io::AsyncWriteExt;
                    if let Some(mut stdin) = posix_loop_write.stdin.take() {
                        stdin
                            .write_all(STANDARD.encode("# Clobber attempt\n").as_bytes())
                            .await
                            .unwrap();
                    }
                    let out = posix_loop_write.wait_with_output().await.unwrap();
                    assert_eq!(
                        out.status.code(),
                        Some(4),
                        "POSIX fallback write should reject symlink loop {loop_spec} with exit 4, got {:?}: {}",
                        out.status.code(),
                        String::from_utf8_lossy(&out.stderr)
                    );
                }
            }
            assert!(
                std::fs::symlink_metadata(&file_loop_a)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "file symlink loop must not be clobbered by POSIX write"
            );

            // Also verify readlink-only POSIX read fallback rejects symlink loops with exit 4 (not 3)
            let readlink_bin = home.join("_readlink_only_bin");
            std::fs::create_dir_all(&readlink_bin).unwrap();
            for tool in ["base64", "readlink"] {
                for dir in ["/usr/bin", "/bin"] {
                    let candidate = Path::new(dir).join(tool);
                    if candidate.exists() {
                        let _ = symlink(&candidate, readlink_bin.join(tool));
                        break;
                    }
                }
            }
            let readlink_loop_read = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_READ_CUSTOMIZATION_SCRIPT,
                    "sh",
                    "~/.gemini/config/rules/loop_a.md",
                    "antigravity",
                ])
                .env("HOME", &home)
                .env("PATH", &readlink_bin)
                .output()
                .await
                .unwrap();
            assert_eq!(
                readlink_loop_read.status.code(),
                Some(4),
                "readlink-only POSIX read fallback should reject symlink loop with exit 4"
            );
        }

        std::fs::remove_dir_all(home).unwrap();
    }

    #[tokio::test]
    async fn validates_customization_paths_and_clears_caches() {
        assert!(validate_customization_rel_or_abs("mcp_config").is_ok());
        assert!(validate_customization_rel_or_abs("~/.gemini/antigravity/rules/a.md").is_ok());
        assert!(validate_customization_rel_or_abs("/etc/passwd").is_err());
        assert!(validate_customization_rel_or_abs("~/.gemini/../.ssh/id_rsa").is_err());

        let dir = std::env::temp_dir().join(format!("agd-storage-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("snapshots")).unwrap();
        let log_file = dir.join("app.log");
        std::fs::write(&log_file, b"hello log\n").unwrap();
        std::fs::write(dir.join("conversations.json"), b"{}").unwrap();
        std::fs::write(dir.join("snapshots/2026-12-15.json"), b"[1,2,3]").unwrap();

        let stats = get_storage_stats(&dir, Some(&log_file)).await.unwrap();
        assert_eq!(stats.log_bytes, 10);
        assert_eq!(stats.cache_bytes, 2);
        assert_eq!(stats.snapshots_bytes, 7);
        assert_eq!(stats.total_bytes, 19);

        let cleared = clear_app_caches(&dir, Some(&log_file), true, true, true)
            .await
            .unwrap();
        assert_eq!(cleared.cleared_bytes, 19);
        assert_eq!(cleared.stats.total_bytes, 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn validates_inline_image_and_artifact_paths() {
        // Brain images and docs are allowed (with or without file://)
        let (p1, m1) = resolve_and_validate_image_path(
            "/root/.gemini/antigravity/brain/abc-123/icon.png",
            None,
        )
        .unwrap();
        assert_eq!(p1, "/root/.gemini/antigravity/brain/abc-123/icon.png");
        assert_eq!(m1, "image/png");

        let (p2, m2) = resolve_and_validate_image_path(
            "file:///code/antigravity-desktop/screenshots-local/a.webp",
            Some("/code/antigravity-desktop"),
        )
        .unwrap();
        assert_eq!(p2, "/code/antigravity-desktop/screenshots-local/a.webp");
        assert_eq!(m2, "image/webp");

        // Relative image resolved under active project
        let (p3, m3) =
            resolve_and_validate_image_path("./assets/logo.svg", Some("/code/antigravity-desktop"))
                .unwrap();
        assert_eq!(p3, "/code/antigravity-desktop/assets/logo.svg");
        assert_eq!(m3, "image/svg+xml");

        // Reject traversal, outside-project paths, and non-image extensions
        assert!(
            resolve_and_validate_image_path("/etc/passwd", Some("/code/antigravity-desktop"))
                .is_err()
        );
        assert!(
            resolve_and_validate_image_path(
                "/root/.gemini/antigravity/brain/a/../../secret.png",
                None
            )
            .is_err()
        );
        assert!(
            resolve_and_validate_image_path("/root/.gemini/antigravity/brain/a/notes.md", None)
                .is_err()
        );
        assert!(resolve_and_validate_image_path("./assets/logo.png", None).is_err());

        // Artifact preview allows brain docs only
        assert_eq!(
            resolve_and_validate_artifact_path(
                "file:///root/.gemini/antigravity/brain/abc/my%20plan.md#L12-L30"
            )
            .unwrap(),
            "/root/.gemini/antigravity/brain/abc/my plan.md"
        );
        assert!(resolve_and_validate_artifact_path("/code/antigravity-desktop/README.md").is_err());
        assert!(
            resolve_and_validate_artifact_path(
                "/root/.gemini/antigravity/brain/a/../../etc/passwd"
            )
            .is_err()
        );
    }

    #[test]
    fn validates_html_preview_entry_and_asset_paths() {
        let dir = std::env::temp_dir().join(format!("agd-html-preview-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir_str = dir.to_string_lossy().replace('\\', "/");

        let valid = resolve_and_validate_html_path("index.html", Some(&dir_str)).unwrap();
        assert!(valid.ends_with("/index.html"));
        assert!(resolve_and_validate_html_path("/etc/index.html", Some(&dir_str)).is_err());
        assert!(resolve_and_validate_html_path("notes.md", Some(&dir_str)).is_err());
        assert!(resolve_and_validate_html_path("../evil.html", Some(&dir_str)).is_err());

        let (asset_path, mime) =
            resolve_preview_asset_path(&dir_str, "./g-mono-eclipse.jpg?v=1", Some(&dir_str))
                .unwrap();
        assert_eq!(asset_path, format!("{dir_str}/g-mono-eclipse.jpg"));
        assert_eq!(mime, "image/jpeg");
        assert!(resolve_preview_asset_path(&dir_str, "../../etc/passwd", Some(&dir_str)).is_err());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn reads_local_dropped_files_safely() {
        let dir = std::env::temp_dir().join(format!("agd-drop-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let text_path = dir.join("notes.ts");
        std::fs::write(&text_path, "export const x = 42;\n").unwrap();
        let text_res = read_local_dropped_file(text_path).await.unwrap();
        assert_eq!(text_res.kind, "text");
        assert_eq!(text_res.name, "notes.ts");
        assert!(!text_res.is_dir);
        assert_eq!(text_res.text.as_deref(), Some("export const x = 42;\n"));

        let png_path = dir.join("pixel.png");
        std::fs::write(&png_path, [0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).unwrap();
        let img_res = read_local_dropped_file(png_path).await.unwrap();
        assert_eq!(img_res.kind, "image");
        assert_eq!(img_res.mime_type.as_deref(), Some("image/png"));
        assert!(img_res
            .data_url
            .as_deref()
            .unwrap_or("")
            .starts_with("data:image/png;base64,"));

        let bin_path = dir.join("blob.bin");
        std::fs::write(&bin_path, [0x01u8, 0x00, 0x02, 0x03]).unwrap();
        let bin_res = read_local_dropped_file(bin_path).await.unwrap();
        assert_eq!(bin_res.kind, "path_only");
        assert!(bin_res.text.is_none());

        let dir_res = read_local_dropped_file(dir.clone()).await.unwrap();
        assert_eq!(dir_res.kind, "path_only");
        assert!(dir_res.is_dir);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn parses_probe_mcp_server_auth_enums_and_errors() {
        // String enum forms
        assert_eq!(
            parse_probe_mcp_server_auth_response(&json!({
                "requirement": "MCP_SERVER_AUTH_REQUIREMENT_NONE"
            })),
            McpAuthRequirement::None
        );
        assert_eq!(
            parse_probe_mcp_server_auth_response(&json!({
                "requirement": "MCP_SERVER_AUTH_REQUIREMENT_OAUTH"
            })),
            McpAuthRequirement::OAuth
        );
        assert_eq!(
            parse_probe_mcp_server_auth_response(&json!({
                "requirement": "MCP_SERVER_AUTH_REQUIREMENT_UNSPECIFIED"
            })),
            McpAuthRequirement::Unspecified
        );

        // Numeric enum forms (0 / 1 / 2) and empty object {}
        assert_eq!(
            parse_probe_mcp_server_auth_response(&json!({ "requirement": 0 })),
            McpAuthRequirement::Unspecified
        );
        assert_eq!(
            parse_probe_mcp_server_auth_response(&json!({ "requirement": 1 })),
            McpAuthRequirement::None
        );
        assert_eq!(
            parse_probe_mcp_server_auth_response(&json!({ "requirement": 2 })),
            McpAuthRequirement::OAuth
        );
        assert_eq!(
            parse_probe_mcp_server_auth_response(&json!({})),
            McpAuthRequirement::Unspecified
        );

        // Build probe result & camelCase JSON serialization
        let oauth_res = build_mcp_auth_probe_result(
            "https://mcp.notion.com/mcp",
            &json!({ "requirement": "MCP_SERVER_AUTH_REQUIREMENT_OAUTH" }),
            42,
        )
        .expect("oauth result");
        assert!(oauth_res.ok);
        assert_eq!(oauth_res.auth_requirement.as_deref(), Some("oauth"));
        assert_eq!(oauth_res.message, "HTTP 端点可达，需要 OAuth 授权登录");
        assert_eq!(oauth_res.latency_ms, 42);
        let oauth_json = serde_json::to_value(&oauth_res).unwrap();
        assert_eq!(oauth_json["authRequirement"], "oauth");

        let none_res = build_mcp_auth_probe_result(
            "https://mcp.example.com/sse",
            &json!({ "requirement": 1 }),
            15,
        )
        .expect("none result");
        assert!(none_res.ok);
        assert_eq!(none_res.auth_requirement.as_deref(), Some("none"));
        assert_eq!(none_res.message, "HTTP 端点可达（无需额外认证）");
        let none_json = serde_json::to_value(&none_res).unwrap();
        assert_eq!(none_json["authRequirement"], "none");

        // Unspecified falls back to HTTP HEAD (returns None)
        assert!(build_mcp_auth_probe_result("https://example.com", &json!({}), 10).is_none());
        assert!(
            build_mcp_auth_probe_result(
                "https://example.com",
                &json!({ "requirement": "MCP_SERVER_AUTH_REQUIREMENT_UNSPECIFIED" }),
                10,
            )
            .is_none()
        );

        // `auth_requirement: None` is omitted from serialized JSON
        let plain = McpProbeResult {
            ok: true,
            resolved_path: "https://example.com".into(),
            message: format_http_head_probe_message(200),
            latency_ms: 8,
            auth_requirement: None,
        };
        let plain_json = serde_json::to_value(&plain).unwrap();
        assert!(plain_json.get("authRequirement").is_none());

        // 404 / unimplemented detection
        assert!(is_rpc_unimplemented_message(
            "exa.language_server_pb.LanguageServerService/ProbeMcpServerAuth returned HTTP 404 Not Found"
        ));
        assert!(is_rpc_unimplemented_message(
            "unimplemented: method ProbeMcpServerAuth not implemented"
        ));
        assert!(is_rpc_unimplemented_message("unknown method ProbeMcpServerAuth"));
        assert!(!is_rpc_unimplemented_message("connection refused"));

        // HTTP HEAD fallback wording for 401 / 403 / 200
        assert_eq!(
            format_http_head_probe_message(401),
            "HTTP 端点可达，但需要认证（状态码 401）"
        );
        assert_eq!(
            format_http_head_probe_message(403),
            "HTTP 端点可达，但需要认证（状态码 403）"
        );
        assert_eq!(
            format_http_head_probe_message(200),
            "HTTP 端点可达（状态码 200）"
        );
    }

    #[tokio::test]
    async fn ls_plugin_config_json_overrides_manifest_and_degrades_on_corrupt_config() {
        let home = std::env::temp_dir().join(format!("agd-ls-plug-list-{}", Uuid::new_v4()));
        let cfg_dir = home.join(".gemini/config");
        let plugins_dir = cfg_dir.join("plugins");
        std::fs::create_dir_all(plugins_dir.join("my-plug")).unwrap();
        std::fs::create_dir_all(plugins_dir.join("disabled-dir.disabled")).unwrap();
        std::fs::create_dir_all(
            plugins_dir.join(crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME),
        )
        .unwrap();

        std::fs::write(
            plugins_dir.join("my-plug/plugin.json"),
            r#"{"name":"my-plug","displayName":"My Display Plugin","version":"1.2.3","description":"Plugin desc","disabled":false}"#,
        )
        .unwrap();
        std::fs::write(
            plugins_dir.join("disabled-dir.disabled/package.json"),
            r#"{"name":"disabled-dir","version":"0.5.0"}"#,
        )
        .unwrap();
        std::fs::write(
            plugins_dir
                .join(crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME)
                .join("plugin.json"),
            r#"{"name":"anticode-browser-routing","displayName":"AntiCode Browser Routing (Managed)","version":"0.1.0"}"#,
        )
        .unwrap();

        #[cfg(unix)]
        let ext_src = {
            use std::os::unix::fs::symlink;
            let src = home.join("external-plugin-src");
            std::fs::create_dir_all(&src).unwrap();
            std::fs::write(
                src.join("plugin.json"),
                r#"{"name":"linked-plug","displayName":"Linked Plugin","version":"2.0.0"}"#,
            )
            .unwrap();
            symlink(&src, plugins_dir.join("linked-plug")).unwrap();
            src
        };

        std::fs::write(
            cfg_dir.join("config.json"),
            r#"{
  "userSettings": {"theme": "dark"},
  "plugins": {
    "my-plug": {"enabled": false, "installedFrom": "marketplace"},
    "disabled-dir.disabled": {"enabled": true}
  }
}"#,
        )
        .unwrap();

        let inv = list_customizations_from_home(&home, "antigravity").unwrap();
        let my_plug = inv
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("my-plug"))
            .expect("my-plug missing");
        assert_eq!(my_plug.name, "My Display Plugin");
        assert!(!my_plug.enabled, "config.json must override plugin.json");
        assert_eq!(my_plug.version.as_deref(), Some("1.2.3"));
        assert!(!my_plug.is_symlink);
        assert!(!my_plug.is_managed);
        assert!(!my_plug.is_builtin);

        let dis_dir = inv
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("disabled-dir.disabled"))
            .expect("disabled-dir.disabled missing");
        assert!(
            dis_dir.enabled,
            "config.json must override .disabled directory suffix"
        );
        assert_eq!(dis_dir.version.as_deref(), Some("0.5.0"));

        let managed = inv
            .plugins
            .iter()
            .find(|p| {
                p.plugin_id.as_deref()
                    == Some(crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME)
            })
            .expect("managed plugin missing");
        assert!(managed.is_managed);
        assert_eq!(managed.name, "AntiCode Browser Routing (Managed)");

        #[cfg(unix)]
        {
            let linked = inv
                .plugins
                .iter()
                .find(|p| p.plugin_id.as_deref() == Some("linked-plug"))
                .expect("linked-plug missing");
            assert!(linked.is_symlink);
            assert!(!linked.is_managed);
            assert_eq!(linked.name, "Linked Plugin");
            assert_eq!(linked.version.as_deref(), Some("2.0.0"));
            let _ = &ext_src;

            // Verify REMOTE_CUSTOMIZATIONS_SCRIPT (Python path and POSIX fallback) match local semantics
            let py_out = hidden_command("sh")
                .args(["-c", REMOTE_CUSTOMIZATIONS_SCRIPT, "sh", "antigravity"])
                .env("HOME", &home)
                .output()
                .await
                .unwrap();
            assert!(
                py_out.status.success(),
                "remote python script failed: {}",
                String::from_utf8_lossy(&py_out.stderr)
            );
            let py_stdout = String::from_utf8(py_out.stdout).unwrap();
            let py_inv: CustomizationInventory =
                if let Some(fb) = py_stdout.strip_prefix("AGD_FALLBACK\n") {
                    parse_remote_customization_fallback(fb)
                } else {
                    serde_json::from_str(py_stdout.trim()).unwrap()
                };
            let py_my = py_inv
                .plugins
                .iter()
                .find(|p| p.plugin_id.as_deref() == Some("my-plug"))
                .unwrap();
            assert!(!py_my.enabled);
            assert_eq!(py_my.name, "My Display Plugin");
            assert_eq!(py_my.version.as_deref(), Some("1.2.3"));
            let py_linked = py_inv
                .plugins
                .iter()
                .find(|p| p.plugin_id.as_deref() == Some("linked-plug"))
                .unwrap();
            assert!(py_linked.is_symlink);
            let py_managed = py_inv
                .plugins
                .iter()
                .find(|p| {
                    p.plugin_id.as_deref()
                        == Some(crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME)
                })
                .unwrap();
            assert!(py_managed.is_managed);

            // POSIX fallback with base64 + tr available (no python3)
            let posix_bin = home.join("_posix_bin");
            std::fs::create_dir_all(&posix_bin).unwrap();
            for tool in ["base64", "tr", "realpath"] {
                for dir in ["/usr/bin", "/bin"] {
                    let cand = Path::new(dir).join(tool);
                    if cand.exists() {
                        let _ = std::os::unix::fs::symlink(&cand, posix_bin.join(tool));
                        break;
                    }
                }
            }
            let fb_out = hidden_command("/bin/sh")
                .args(["-c", REMOTE_CUSTOMIZATIONS_SCRIPT, "sh", "antigravity"])
                .env("HOME", &home)
                .env("PATH", &posix_bin)
                .output()
                .await
                .unwrap();
            assert!(fb_out.status.success());
            let fb_stdout = String::from_utf8(fb_out.stdout).unwrap();
            let fb_body = fb_stdout
                .strip_prefix("AGD_FALLBACK\n")
                .expect("expected AGD_FALLBACK");
            let fb_inv = parse_remote_customization_fallback(fb_body);
            let fb_my = fb_inv
                .plugins
                .iter()
                .find(|p| p.plugin_id.as_deref() == Some("my-plug"))
                .unwrap();
            assert!(!fb_my.enabled);
            assert_eq!(fb_my.name, "My Display Plugin");
            assert_eq!(fb_my.version.as_deref(), Some("1.2.3"));
            let fb_linked = fb_inv
                .plugins
                .iter()
                .find(|p| p.plugin_id.as_deref() == Some("linked-plug"))
                .unwrap();
            assert!(fb_linked.is_symlink);
            let fb_managed = fb_inv
                .plugins
                .iter()
                .find(|p| {
                    p.plugin_id.as_deref()
                        == Some(crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME)
                })
                .unwrap();
            assert!(fb_managed.is_managed);
        }

        // Corrupt config.json gracefully degrades to manifest / directory suffix
        std::fs::write(cfg_dir.join("config.json"), "{ corrupt json").unwrap();
        let degraded = list_customizations_from_home(&home, "antigravity").unwrap();
        let my_degraded = degraded
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("my-plug"))
            .unwrap();
        assert!(
            my_degraded.enabled,
            "corrupt config.json should fall back to plugin.json disabled=false"
        );
        let dis_degraded = degraded
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("disabled-dir.disabled"))
            .unwrap();
        assert!(
            !dis_degraded.enabled,
            "corrupt config.json should fall back to .disabled suffix"
        );

        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn ls_plugin_config_json_lossless_toggle_and_remove_and_rejects_corrupt() {
        let original = r#"{
  "sidecars": {"browser": {"port": 9999}},
  "userSettings": {"locale": "zh-CN"},
  "conversationGroups": [{"id": "g1", "name": "Work"}],
  "skills": {"custom": {"enabled": true}},
  "plugins": {
    "alpha": {
      "enabled": true,
      "installedFrom": "https://registry.example/alpha",
      "mcp": {"servers": ["s1"]},
      "bundle": {"sha256": "deadbeef"},
      "installDir": "/home/u/.gemini/config/plugins/alpha",
      "installProvenance": "marketplace"
    },
    "beta": {
      "enabled": false,
      "installedFrom": "local"
    }
  }
}"#;

        let disabled = set_plugin_enabled_in_config_json(original, "alpha", false).unwrap();
        let v: Value = serde_json::from_str(&disabled).unwrap();
        assert_eq!(v["sidecars"]["browser"]["port"], 9999);
        assert_eq!(v["userSettings"]["locale"], "zh-CN");
        assert_eq!(v["conversationGroups"][0]["name"], "Work");
        assert_eq!(v["skills"]["custom"]["enabled"], true);
        assert_eq!(v["plugins"]["alpha"]["enabled"], false);
        assert_eq!(
            v["plugins"]["alpha"]["installedFrom"],
            "https://registry.example/alpha"
        );
        assert_eq!(v["plugins"]["alpha"]["mcp"]["servers"][0], "s1");
        assert_eq!(v["plugins"]["alpha"]["bundle"]["sha256"], "deadbeef");
        assert_eq!(
            v["plugins"]["alpha"]["installDir"],
            "/home/u/.gemini/config/plugins/alpha"
        );
        assert_eq!(v["plugins"]["alpha"]["installProvenance"], "marketplace");
        assert_eq!(v["plugins"]["beta"]["enabled"], false);
        assert_eq!(v["plugins"]["beta"]["installedFrom"], "local");

        // Empty string initializes cleanly
        let created = set_plugin_enabled_in_config_json("", "builtin-helper", false).unwrap();
        let cv: Value = serde_json::from_str(&created).unwrap();
        assert_eq!(cv["plugins"]["builtin-helper"]["enabled"], false);

        // Lossless removal preserves sibling keys and other plugins
        let removed = remove_plugin_from_config_json(&disabled, "alpha")
            .unwrap()
            .expect("expected updated config");
        let rv: Value = serde_json::from_str(&removed).unwrap();
        assert!(rv["plugins"].get("alpha").is_none());
        assert_eq!(rv["plugins"]["beta"]["enabled"], false);
        assert_eq!(rv["sidecars"]["browser"]["port"], 9999);
        assert_eq!(rv["userSettings"]["locale"], "zh-CN");
        assert_eq!(rv["conversationGroups"][0]["id"], "g1");
        assert_eq!(rv["skills"]["custom"]["enabled"], true);

        // Removing absent plugin returns Ok(None)
        assert!(
            remove_plugin_from_config_json(&removed, "nonexistent")
                .unwrap()
                .is_none()
        );
        assert!(
            remove_plugin_from_config_json("", "alpha")
                .unwrap()
                .is_none()
        );

        // Reject corrupt JSON and non-object roots / plugins / plugin entry
        for bad in [
            "{not valid json",
            "[]",
            "\"string\"",
            r#"{"plugins": []}"#,
            r#"{"plugins": null}"#,
            r#"{"plugins": "invalid"}"#,
        ] {
            assert!(
                set_plugin_enabled_in_config_json(bad, "alpha", false).is_err(),
                "expected error for malformed config: {bad}"
            );
            assert!(
                remove_plugin_from_config_json(bad, "alpha").is_err(),
                "expected remove error for malformed config: {bad}"
            );
        }
        assert!(
            set_plugin_enabled_in_config_json(r#"{"plugins":{"alpha":"not-an-object"}}"#, "alpha", true)
                .is_err()
        );
    }

    #[test]
    fn parse_and_merge_ls_plugins_merges_live_state_builtin_dedups_and_sorts() {
        let mut plugins = vec![
            CustomItem {
                name: "Zeta Linked".to_owned(),
                kind: "plugin".to_owned(),
                path: "/home/u/.gemini/config/plugins/zeta-link".to_owned(),
                description: String::new(),
                enabled: true,
                plugin_id: Some("zeta-link".to_owned()),
                is_builtin: false,
                is_symlink: true,
                is_managed: false,
                force_disabled: false,
                disabled_reason: None,
                version: None,
                installed_from_id: None,
                installed_from_marketplace: None,
                installed_from_version: None,
            },
            CustomItem {
                name: "alpha-user".to_owned(),
                kind: "plugin".to_owned(),
                path: "/home/u/.gemini/config/plugins/alpha-user".to_owned(),
                description: "Local desc".to_owned(),
                enabled: true,
                plugin_id: Some("alpha-user".to_owned()),
                is_builtin: false,
                is_symlink: false,
                is_managed: false,
                force_disabled: false,
                disabled_reason: None,
                version: Some("1.0.0".to_owned()),
                installed_from_id: None,
                installed_from_marketplace: None,
                installed_from_version: None,
            },
        ];

        let huge_readme = "X".repeat(20_000);
        let long_desc = "word ".repeat(80);
        let resp = json!({
            "plugins": [
                {
                    "name": "zeta-link",
                    "displayName": "Zeta Linked",
                    "path": "/home/u/.gemini/config/plugins/zeta-link/",
                    "disabled": true,
                    "forceDisabled": true,
                    "disabledReason": "Disabled by enterprise policy",
                    "description": long_desc,
                    "version": "2.1.0",
                    "isBuiltin": false,
                    "readme": huge_readme,
                    "skills": [{"content": huge_readme}]
                },
                {
                    "name": "builtin-zeta",
                    "displayName": "Builtin Zeta",
                    "path": "/opt/antigravity/resources/builtin/plugins/builtin-zeta",
                    "disabled": false,
                    "description": "Built-in search tools",
                    "version": "3.0.0",
                    "isBuiltin": true,
                    "readme": huge_readme
                },
                {
                    "name": "builtin-alpha",
                    "displayName": "Builtin Alpha",
                    "path": "C:\\Program Files\\Antigravity\\builtin\\plugins\\builtin-alpha\\",
                    "disabled": true,
                    "description": "Built-in alpha tools"
                },
                {
                    "name": "builtin-alpha",
                    "displayName": "Builtin Alpha Duplicate",
                    "path": "C:\\Program Files\\Antigravity\\builtin\\plugins\\builtin-alpha",
                    "disabled": true
                }
            ]
        });

        parse_and_merge_ls_plugins(&mut plugins, &resp);

        // Order: non-builtin first (alpha-user, Zeta Linked), then builtin (Builtin Alpha, Builtin Zeta)
        let ids: Vec<&str> = plugins
            .iter()
            .map(|p| p.plugin_id.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(
            ids,
            vec!["alpha-user", "zeta-link", "builtin-alpha", "builtin-zeta"]
        );

        let zeta = &plugins[1];
        assert!(zeta.is_symlink, "must preserve disk is_symlink");
        assert_eq!(zeta.path, "/home/u/.gemini/config/plugins/zeta-link");
        assert!(!zeta.enabled);
        assert!(zeta.force_disabled);
        assert_eq!(
            zeta.disabled_reason.as_deref(),
            Some("Disabled by enterprise policy")
        );
        assert_eq!(zeta.version.as_deref(), Some("2.1.0"));
        assert!(zeta.description.chars().count() <= MAX_DESC_CHARS + 3);

        let b_alpha = &plugins[2];
        assert!(b_alpha.is_builtin, "must detect Windows builtin path");
        assert!(!b_alpha.enabled);
        assert_eq!(b_alpha.plugin_id.as_deref(), Some("builtin-alpha"));

        let b_zeta = &plugins[3];
        assert!(b_zeta.is_builtin);
        assert!(b_zeta.enabled);

        // Verify camelCase serialization and absence of huge payloads
        let serialized = serde_json::to_string(&plugins).unwrap();
        assert!(serialized.len() < 4096);
        assert!(serialized.contains("\"pluginId\""));
        assert!(serialized.contains("\"isBuiltin\""));
        assert!(serialized.contains("\"isSymlink\""));
        assert!(serialized.contains("\"isManaged\""));
        assert!(serialized.contains("\"forceDisabled\""));
        assert!(serialized.contains("\"disabledReason\""));

        let action_json = serde_json::to_value(LsPluginActionResult {
            plugin_id: "zeta-link".to_owned(),
            used_ls_rpc: true,
            refreshed_mcp: true,
            removed_symlink: false,
        })
        .unwrap();
        assert_eq!(action_json["pluginId"], "zeta-link");
        assert_eq!(action_json["usedLsRpc"], true);
        assert_eq!(action_json["refreshedMcp"], true);
        assert_eq!(action_json["removedSymlink"], false);

        // Classify DeletePlugin responses
        assert_eq!(
            classify_delete_plugin_response(&json!({ "success": true })),
            DeletePluginRpcOutcome::Success
        );
        assert_eq!(
            classify_delete_plugin_response(&json!({})),
            DeletePluginRpcOutcome::Success
        );
        assert!(matches!(
            classify_delete_plugin_response(&json!({
                "success": false,
                "error": "Cannot delete builtin plugin"
            })),
            DeletePluginRpcOutcome::Rejected(_)
        ));
        assert!(matches!(
            classify_delete_plugin_response(&json!({
                "success": false,
                "message": "unimplemented"
            })),
            DeletePluginRpcOutcome::Fallback(_)
        ));
    }

    #[tokio::test]
    async fn toggle_ls_plugin_in_home_writes_atomic_0600_and_supports_builtin() {
        let home = std::env::temp_dir().join(format!("agd-ls-plug-toggle-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();

        // Works even when config.json and plugin directory do not exist (e.g. builtin plugin)
        toggle_ls_plugin_in_home(&home, "builtin-web-search", false)
            .await
            .unwrap();
        let cfg_path = home.join(".gemini/config/config.json");
        let parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(parsed["plugins"]["builtin-web-search"]["enabled"], false);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                mode, 0o600,
                "config.json must be written with 0600 permissions, got {:o}",
                mode
            );
        }

        // Toggle back to true and verify unrelated keys are preserved
        std::fs::write(
            &cfg_path,
            r#"{"userSettings":{"lang":"zh"},"plugins":{"builtin-web-search":{"enabled":false,"bundle":"v1"}}}"#,
        )
        .unwrap();
        toggle_ls_plugin_in_home(&home, "builtin-web-search", true)
            .await
            .unwrap();
        let parsed2: Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(parsed2["userSettings"]["lang"], "zh");
        assert_eq!(parsed2["plugins"]["builtin-web-search"]["enabled"], true);
        assert_eq!(parsed2["plugins"]["builtin-web-search"]["bundle"], "v1");

        // Corrupt config.json must fail without overwriting
        std::fs::write(&cfg_path, "{ broken!").unwrap();
        assert!(
            toggle_ls_plugin_in_home(&home, "builtin-web-search", false)
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), "{ broken!");

        std::fs::remove_dir_all(home).unwrap();
    }

    #[tokio::test]
    async fn uninstall_ls_plugin_in_home_enforces_security_guards_and_unlinks_symlinks_safely() {
        let home = std::env::temp_dir().join(format!("agd-ls-plug-uninst-{}", Uuid::new_v4()));
        let cfg_dir = home.join(".gemini/config");
        let cfg_plugins = cfg_dir.join("plugins");
        let app_plugins = home.join(".gemini/antigravity/plugins");
        std::fs::create_dir_all(cfg_plugins.join("normal-plug")).unwrap();
        std::fs::create_dir_all(app_plugins.join("legacy-plug")).unwrap();
        std::fs::create_dir_all(
            cfg_plugins.join(crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME),
        )
        .unwrap();

        std::fs::write(
            cfg_plugins.join("normal-plug/plugin.json"),
            r#"{"name":"normal-plug"}"#,
        )
        .unwrap();
        std::fs::write(
            app_plugins.join("legacy-plug/plugin.json"),
            r#"{"name":"legacy-plug"}"#,
        )
        .unwrap();
        std::fs::write(
            cfg_dir.join("config.json"),
            r#"{
  "userSettings": {"keep": true},
  "plugins": {
    "normal-plug": {"enabled": true},
    "legacy-plug": {"enabled": true},
    "linked-plug": {"enabled": true},
    "anticode-browser-routing": {"enabled": true}
  }
}"#,
        )
        .unwrap();

        // 1. Reject managed plugins (browser routing & reply suggestions)
        assert!(
            uninstall_ls_plugin_in_home(
                &home,
                "antigravity",
                crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME,
                None,
                None,
            )
            .await
            .is_err()
        );
        assert!(
            uninstall_ls_plugin_in_home(
                &home,
                "antigravity",
                crate::browser::tunnel::MANAGED_REPLY_SUGGESTIONS_PLUGIN_NAME,
                None,
                None,
            )
            .await
            .is_err()
        );
        assert!(
            cfg_plugins
                .join(crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME)
                .is_dir()
        );

        // 2. Reject invalid plugin IDs
        let too_long = "a".repeat(129);
        for bad_id in [
            "",
            "   ",
            ".",
            "..",
            "../foo",
            "a/b",
            "a\\b",
            ".hidden",
            "bad\0id",
            "bad\nid",
            too_long.as_str(),
        ] {
            assert!(
                validate_ls_plugin_id(bad_id).is_err(),
                "expected invalid plugin_id error for {bad_id:?}"
            );
            assert!(
                uninstall_ls_plugin_in_home(&home, "antigravity", bad_id, None, None)
                    .await
                    .is_err()
            );
        }

        // 3. Reject builtin paths, out-of-bounds paths, mismatched paths, and nonexistent plugins
        assert!(
            uninstall_ls_plugin_in_home(
                &home,
                "antigravity",
                "normal-plug",
                Some("/opt/antigravity/builtin/plugins/normal-plug"),
                None,
            )
            .await
            .is_err()
        );
        assert!(
            uninstall_ls_plugin_in_home(
                &home,
                "antigravity",
                "normal-plug",
                Some("C:\\Program Files\\Antigravity\\builtin\\plugins\\normal-plug"),
                None,
            )
            .await
            .is_err()
        );
        let outside = home.join("outside/normal-plug");
        std::fs::create_dir_all(&outside).unwrap();
        assert!(
            uninstall_ls_plugin_in_home(
                &home,
                "antigravity",
                "normal-plug",
                Some(&outside.to_string_lossy()),
                None,
            )
            .await
            .is_err()
        );
        assert!(outside.is_dir(), "outside directory must never be touched");
        assert!(
            uninstall_ls_plugin_in_home(
                &home,
                "antigravity",
                "normal-plug",
                Some(&cfg_plugins.join("other-plug").to_string_lossy()),
                None,
            )
            .await
            .is_err()
        );
        assert!(
            uninstall_ls_plugin_in_home(&home, "antigravity", "builtin-only-plugin", None, None)
                .await
                .is_err()
        );

        // 4. Uninstall normal directory under ~/.gemini/config/plugins and clean config.json
        let res_normal = uninstall_ls_plugin_in_home(
            &home,
            "antigravity",
            "normal-plug",
            Some(&cfg_plugins.join("normal-plug").to_string_lossy()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(res_normal.plugin_id, "normal-plug");
        assert!(!res_normal.used_ls_rpc);
        assert!(!res_normal.refreshed_mcp);
        assert!(!res_normal.removed_symlink);
        assert!(!cfg_plugins.join("normal-plug").exists());

        // 5. Uninstall legacy directory under ~/.gemini/antigravity/plugins
        let res_legacy = uninstall_ls_plugin_in_home(
            &home,
            "antigravity",
            "legacy-plug",
            None,
            None,
        )
        .await
        .unwrap();
        assert!(!res_legacy.removed_symlink);
        assert!(!app_plugins.join("legacy-plug").exists());

        // 6. Symlink plugin: ONLY unlink the symlink; external source directory MUST remain intact
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let external_src = home.join("external-source/my-plugin-repo");
            std::fs::create_dir_all(&external_src).unwrap();
            std::fs::write(external_src.join("keep.txt"), "precious data").unwrap();
            let link_entry = cfg_plugins.join("linked-plug");
            symlink(&external_src, &link_entry).unwrap();

            let res_link = uninstall_ls_plugin_in_home(
                &home,
                "antigravity",
                "linked-plug",
                Some(&link_entry.to_string_lossy()),
                None,
            )
            .await
            .unwrap();
            assert!(res_link.removed_symlink);
            assert!(!res_link.used_ls_rpc);
            assert!(
                std::fs::symlink_metadata(&link_entry).is_err(),
                "symlink entry should be unlinked"
            );
            assert_eq!(
                std::fs::read_to_string(external_src.join("keep.txt")).unwrap(),
                "precious data",
                "external symlink target directory MUST NOT be deleted"
            );

            // Remote inspect/remove shell scripts safety check (symlink unlink & rmdir guard)
            let remote_link = cfg_plugins.join("remote-linked");
            symlink(&external_src, &remote_link).unwrap();
            let inspect_link = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_INSPECT_PLUGIN_SCRIPT,
                    "sh",
                    "antigravity",
                    "remote-linked",
                    &remote_link.to_string_lossy(),
                ])
                .env("HOME", &home)
                .output()
                .await
                .unwrap();
            assert!(inspect_link.status.success());
            let inspect_stdout = String::from_utf8(inspect_link.stdout).unwrap();
            assert!(
                inspect_stdout.starts_with("OK:config\tSYMLINK\t"),
                "unexpected inspect output: {inspect_stdout}"
            );

            // rmdir mode MUST refuse symlinks
            let rmdir_on_link = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_REMOVE_PLUGIN_SCRIPT,
                    "sh",
                    "rmdir",
                    "antigravity",
                    "remote-linked",
                    "config",
                ])
                .env("HOME", &home)
                .output()
                .await
                .unwrap();
            assert!(
                !rmdir_on_link.status.success(),
                "remote rmdir script must refuse symlink targets"
            );
            assert!(std::fs::symlink_metadata(&remote_link).is_ok());

            // unlink mode removes ONLY the symlink, leaving external source untouched
            let unlink_out = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_REMOVE_PLUGIN_SCRIPT,
                    "sh",
                    "unlink",
                    "antigravity",
                    "remote-linked",
                    "config",
                ])
                .env("HOME", &home)
                .output()
                .await
                .unwrap();
            assert!(unlink_out.status.success());
            assert!(std::fs::symlink_metadata(&remote_link).is_err());
            assert_eq!(
                std::fs::read_to_string(external_src.join("keep.txt")).unwrap(),
                "precious data"
            );

            // Remote inspect rejects outside path
            let inspect_outside = hidden_command("/bin/sh")
                .args([
                    "-c",
                    REMOTE_INSPECT_PLUGIN_SCRIPT,
                    "sh",
                    "antigravity",
                    "normal-plug",
                    &outside.to_string_lossy(),
                ])
                .env("HOME", &home)
                .output()
                .await
                .unwrap();
            assert_eq!(
                String::from_utf8(inspect_outside.stdout).unwrap().trim(),
                "ERR:OUTSIDE_ALLOWED"
            );

            // Escaped parent plugins directory (symlinked outside ~/.gemini) must be rejected
            let escaped_home =
                std::env::temp_dir().join(format!("agd-ls-plug-esc-{}", Uuid::new_v4()));
            std::fs::create_dir_all(escaped_home.join(".gemini/config")).unwrap();
            let escaped_target = escaped_home.join("outside_plugins");
            std::fs::create_dir_all(escaped_target.join("victim")).unwrap();
            symlink(&escaped_target, escaped_home.join(".gemini/config/plugins")).unwrap();
            assert!(
                uninstall_ls_plugin_in_home(&escaped_home, "antigravity", "victim", None, None)
                    .await
                    .is_err()
            );
            assert!(escaped_target.join("victim").is_dir());
            std::fs::remove_dir_all(escaped_home).unwrap();
        }

        // Verify config.json cleaned uninstalled entries while preserving userSettings & managed plugin
        let final_cfg: Value =
            serde_json::from_str(&std::fs::read_to_string(cfg_dir.join("config.json")).unwrap())
                .unwrap();
        assert_eq!(final_cfg["userSettings"]["keep"], true);
        assert!(final_cfg["plugins"].get("normal-plug").is_none());
        assert!(final_cfg["plugins"].get("legacy-plug").is_none());
        #[cfg(unix)]
        assert!(final_cfg["plugins"].get("linked-plug").is_none());
        assert_eq!(
            final_cfg["plugins"][crate::browser::tunnel::MANAGED_BROWSER_ROUTING_PLUGIN_NAME]
                ["enabled"],
            true
        );

        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn installed_from_extracted_from_disk_config_and_merged_from_ls() {
        let home = std::env::temp_dir().join(format!("agd-inst-from-{}", Uuid::new_v4()));
        let cfg_dir = home.join(".gemini/config");
        let plugins_dir = cfg_dir.join("plugins");
        std::fs::create_dir_all(plugins_dir.join("demo-direct")).unwrap();
        std::fs::create_dir_all(plugins_dir.join("demo-nested")).unwrap();
        std::fs::write(
            cfg_dir.join("config.json"),
            r#"{
  "plugins": {
    "demo-direct": {
      "enabled": true,
      "installedFrom": {
        "id": "demo-mkt/plugin/demo-direct",
        "marketplace": "demo-mkt",
        "version": "1.0.0"
      }
    },
    "demo-nested": {
      "enabled": false,
      "userConfig": {
        "installedFrom": {
          "id": "demo-mkt/plugin/demo-nested",
          "marketplace": "demo-mkt",
          "version": "0.9.0"
        }
      }
    }
  }
}"#,
        )
        .unwrap();

        let mut inv = list_customizations_from_home(&home, "antigravity").unwrap();
        let direct = inv
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("demo-direct"))
            .unwrap();
        assert_eq!(
            direct.installed_from_id.as_deref(),
            Some("demo-mkt/plugin/demo-direct")
        );
        assert_eq!(
            direct.installed_from_marketplace.as_deref(),
            Some("demo-mkt")
        );
        assert_eq!(direct.installed_from_version.as_deref(), Some("1.0.0"));

        let nested = inv
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("demo-nested"))
            .unwrap();
        assert!(!nested.enabled);
        assert_eq!(
            nested.installed_from_id.as_deref(),
            Some("demo-mkt/plugin/demo-nested")
        );
        assert_eq!(nested.installed_from_version.as_deref(), Some("0.9.0"));

        // Merge live LS response: updates version on demo-direct, keeps disk installedFrom when LS omits it on demo-nested,
        // and reads userConfig.installedFrom on an LS-only entry.
        let ls_resp = json!({
            "plugins": [
                {
                    "name": "demo-direct",
                    "displayName": "Demo Direct",
                    "path": plugins_dir.join("demo-direct").to_string_lossy(),
                    "installedFrom": {
                        "id": "demo-mkt/plugin/demo-direct",
                        "marketplace": "demo-mkt",
                        "version": "1.2.0"
                    }
                },
                {
                    "name": "demo-nested",
                    "displayName": "Demo Nested",
                    "path": plugins_dir.join("demo-nested").to_string_lossy(),
                    "disabled": true
                },
                {
                    "name": "demo-ls-only",
                    "displayName": "Demo LS Only",
                    "path": "/remote/plugins/demo-ls-only",
                    "userConfig": {
                        "installedFrom": {
                            "id": "demo-mkt/plugin/demo-ls-only",
                            "marketplace": "demo-mkt",
                            "version": "2.0.0"
                        }
                    }
                }
            ]
        });
        parse_and_merge_ls_plugins(&mut inv.plugins, &ls_resp);

        let direct2 = inv
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("demo-direct"))
            .unwrap();
        assert_eq!(direct2.installed_from_version.as_deref(), Some("1.2.0"));

        let nested2 = inv
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("demo-nested"))
            .unwrap();
        assert_eq!(
            nested2.installed_from_id.as_deref(),
            Some("demo-mkt/plugin/demo-nested")
        );

        let ls_only = inv
            .plugins
            .iter()
            .find(|p| p.plugin_id.as_deref() == Some("demo-ls-only"))
            .unwrap();
        assert_eq!(
            ls_only.installed_from_id.as_deref(),
            Some("demo-mkt/plugin/demo-ls-only")
        );
        assert_eq!(ls_only.installed_from_version.as_deref(), Some("2.0.0"));

        // Verify camelCase JSON keys
        let val = serde_json::to_value(ls_only).unwrap();
        assert_eq!(val["installedFromId"], "demo-mkt/plugin/demo-ls-only");
        assert_eq!(val["installedFromMarketplace"], "demo-mkt");
        assert_eq!(val["installedFromVersion"], "2.0.0");

        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn marketplace_customization_parses_empty_200_and_plugin_or_skill_preview() {
        // Pitfall #2: 200 {} (missing customization) must return None, not an error
        assert_eq!(
            parse_marketplace_customization_response("mkt/plugin/missing", &json!({})),
            None
        );

        // Pitfall #4: top-level { customization, plugin } with no outer `preview` wrapper
        let plugin_resp = json!({
            "customization": {
                "id": "demo-mkt/plugin/demo-tool",
                "marketplace": "demo-mkt",
                "displayName": "Demo Tool",
                "description": "Integration tool",
                "logo": "https://example.com/logo.png",
                "version": "1.4.2",
                "plugin": { "hasHooks": true },
                "author": { "name": "Demo Team", "url": "https://example.com" },
                "homepage": "https://example.com/tool",
                "repository": "https://example.com/repo",
                "forceDisabled": true,
                "disabledReason": "Blocked by org policy"
            },
            "plugin": {
                "name": "demo-tool",
                "readme": "# Demo Tool\nUsage guide"
            }
        });
        let info =
            parse_marketplace_customization_response("demo-mkt/plugin/demo-tool", &plugin_resp)
                .expect("should parse plugin customization");
        assert_eq!(info.id, "demo-mkt/plugin/demo-tool");
        assert_eq!(info.marketplace, "demo-mkt");
        assert_eq!(info.display_name, "Demo Tool");
        assert_eq!(info.kind, "plugin");
        assert_eq!(info.has_hooks, Some(true));
        assert_eq!(info.author_name.as_deref(), Some("Demo Team"));
        assert_eq!(info.author_url.as_deref(), Some("https://example.com"));
        assert_eq!(info.force_disabled, Some(true));
        assert_eq!(info.disabled_reason.as_deref(), Some("Blocked by org policy"));
        assert_eq!(info.readme.as_deref(), Some("# Demo Tool\nUsage guide"));

        let serialized = serde_json::to_value(&info).unwrap();
        assert_eq!(serialized["displayName"], "Demo Tool");
        assert_eq!(serialized["authorName"], "Demo Team");
        assert_eq!(serialized["authorUrl"], "https://example.com");
        assert_eq!(serialized["forceDisabled"], true);
        assert_eq!(serialized["disabledReason"], "Blocked by org policy");
        assert_eq!(serialized["hasHooks"], true);

        // Skill customization: `customization.skill: {}` + top-level `skill.skillMd`
        let skill_resp = json!({
            "customization": {
                "id": "demo-mkt/skill/demo-skill",
                "marketplace": "demo-mkt",
                "displayName": "Demo Skill",
                "skill": {}
            },
            "skill": {
                "skillMd": "---\nname: demo-skill\n---\nInstructions"
            }
        });
        let skill =
            parse_marketplace_customization_response("demo-mkt/skill/demo-skill", &skill_resp)
                .expect("should parse skill customization");
        assert_eq!(skill.kind, "skill");
        assert_eq!(skill.has_hooks, None);
        assert_eq!(
            skill.readme.as_deref(),
            Some("---\nname: demo-skill\n---\nInstructions")
        );
    }

    #[test]
    fn install_marketplace_handles_success_409_error_info_and_message_fallback() {
        // 200 OK success
        let ok = parse_install_marketplace_response(
            200,
            &json!({
                "success": true,
                "message": "Plugin installed successfully",
                "installDir": "demo-tool"
            }),
        )
        .unwrap();
        assert!(ok.success);
        assert_eq!(ok.install_dir.as_deref(), Some("demo-tool"));
        assert!(ok.conflict.is_none());

        // Pitfall #1: 409 Conflict with google.rpc.ErrorInfo in details[].debug
        let conflict_resp = json!({
            "code": "already_exists",
            "message": "Another plugin is already installed in the folder \"demo-tool\". Uninstall it first, then install \"Demo Tool\" again.",
            "details": [
                {
                    "type": "google.rpc.ErrorInfo",
                    "value": "base64...",
                    "debug": {
                        "reason": "MARKETPLACE_INSTALL_DIR_OCCUPIED",
                        "domain": "jetski.corp.google.com",
                        "metadata": {
                            "kind": "plugin",
                            "install_dir": "demo-tool"
                        }
                    }
                }
            ]
        });
        let res = parse_install_marketplace_response(409, &conflict_resp).unwrap();
        assert!(!res.success);
        assert!(res.install_dir.is_none());
        let conflict = res
            .conflict
            .as_ref()
            .expect("must return structured conflict");
        assert_eq!(conflict.install_dir, "demo-tool");
        assert_eq!(conflict.kind.as_deref(), Some("plugin"));
        assert!(conflict.message.contains("demo-tool"));
        let res_json = serde_json::to_value(&res).unwrap();
        assert_eq!(res_json["conflict"]["installDir"], "demo-tool");
        assert_eq!(res_json["conflict"]["kind"], "plugin");

        // Fallback extraction from message when details is absent
        let fallback_conflict = json!({
            "code": "already_exists",
            "message": "Another skill is already installed in the folder \"my-skill\". Uninstall it first, then install \"My Skill\" again."
        });
        let res2 = parse_install_marketplace_response(409, &fallback_conflict).unwrap();
        assert!(!res2.success);
        let c2 = res2.conflict.expect("must parse fallback conflict");
        assert_eq!(c2.install_dir, "my-skill");
        assert_eq!(c2.kind.as_deref(), Some("skill"));

        // Other non-2xx errors return Err with clear messages
        for (status, body) in [
            (400, json!({"code": "invalid_argument", "message": "id is required"})),
            (403, json!({"code": "permission_denied", "message": "marketplace is disabled by administrator policy"})),
            (404, json!({"code": "not_found", "message": "customization \"x\" not found in the catalog"})),
            (500, json!({"code": "internal", "message": "boom"})),
        ] {
            let err = parse_install_marketplace_response(status, &body).unwrap_err();
            assert!(!err.to_string().is_empty());
        }
    }

    #[test]
    fn list_plugin_auth_providers_handles_zero_value_omission_provider_type_and_cannot_be_default() {
        // Connect protojson omits empty arrays/false booleans -> `{}` must parse as empty Vec
        let empty = parse_list_plugin_auth_providers_response(&json!({})).unwrap();
        assert!(empty.is_empty());

        let resp = json!({
            "providers": [
                {
                    "plugin": "demo-tool",
                    "provider": "primary-oauth",
                    "type": "oauth2",
                    "domains": ["api.example.com"],
                    "scopes": ["read:user"],
                    "storageKey": "internal-secret-key-must-not-leak",
                    "connected": true,
                    "identity": "alice",
                    "accounts": [
                        {
                            "accountId": "acct-local-1",
                            "identity": "alice",
                            "isDefault": true,
                            "source": "PLUGIN_AUTH_ACCOUNT_SOURCE_LOCAL"
                        },
                        {
                            "accountId": "acct-remote-2",
                            "alias": "work",
                            "label": "Work Account",
                            "needsAuth": true,
                            "needsAuthReason": "token expired",
                            "source": "PLUGIN_AUTH_ACCOUNT_SOURCE_REMOTE",
                            "cannotBeDefault": true
                        }
                    ]
                },
                {
                    "plugin": "demo-tool",
                    "provider": "secondary-key",
                    "type": "api_key",
                    "optional": true,
                    "clis": ["demo-cli"],
                    "description": "Personal API token",
                    "setupInstructions": "Create token in settings",
                    "setupUrl": "https://example.com/tokens"
                }
            ]
        });
        let items = parse_list_plugin_auth_providers_response(&resp).unwrap();
        assert_eq!(items.len(), 2);

        let p0 = &items[0];
        assert_eq!(p0.provider_type, "oauth2");
        assert!(p0.connected);
        assert!(!p0.needs_auth);
        assert!(!p0.sign_in_pending);
        assert_eq!(p0.accounts.len(), 2);
        assert_eq!(p0.accounts[0].source.as_deref(), Some("local"));
        assert_eq!(p0.accounts[0].cannot_be_default, None);
        assert_eq!(p0.accounts[1].source.as_deref(), Some("remote"));
        assert_eq!(p0.accounts[1].cannot_be_default, Some(true));
        assert!(p0.accounts[1].needs_auth);
        assert_eq!(p0.accounts[1].label.as_deref(), Some("Work Account"));

        let p1 = &items[1];
        assert_eq!(p1.provider_type, "api_key");
        assert!(!p1.connected);
        assert_eq!(p1.optional, Some(true));
        assert_eq!(p1.clis, vec!["demo-cli"]);
        assert!(p1.accounts.is_empty());

        // Verify camelCase output & storageKey exclusion
        let serialized = serde_json::to_string(&items).unwrap();
        assert!(serialized.contains("\"providerType\":\"oauth2\""));
        assert!(serialized.contains("\"providerType\":\"api_key\""));
        assert!(serialized.contains("\"cannotBeDefault\":true"));
        assert!(serialized.contains("\"setupInstructions\":\"Create token in settings\""));
        assert!(serialized.contains("\"setupUrl\":\"https://example.com/tokens\""));
        assert!(!serialized.contains("storageKey"));
        assert!(!serialized.contains("internal-secret-key-must-not-leak"));
    }

    #[test]
    fn security_validators_enforce_catalog_id_auth_url_and_sign_in_mode() {
        // Valid catalog IDs
        for ok in [
            "demo-mkt/plugin/demo-tool",
            "org.example/skill/foo_bar@1.0:v2-alpha",
            "a",
        ] {
            assert_eq!(validate_marketplace_catalog_id(ok).unwrap(), ok);
        }
        // Invalid catalog IDs
        let too_long = "a".repeat(257);
        for bad in [
            "",
            ".",
            "..",
            "../etc/passwd",
            "org/../secret",
            "org/./tool",
            "org/..",
            "./tool",
            "has space",
            "demo/plugin/tool?x=1",
            "demo/plugin/tool#frag",
            "demo\\tool",
            "demo\ntool",
            "中文/plugin",
            too_long.as_str(),
        ] {
            assert!(
                validate_marketplace_catalog_id(bad).is_err(),
                "expected catalog_id error for {bad:?}"
            );
        }

        // Valid authUrl whitelist
        for ok_url in [
            "https://auth.example.com/oauth/authorize?client_id=123",
            "http://localhost:8765/callback?state=abc",
            "http://127.0.0.1:49152/auth",
            "http://LOCALHOST/login",
        ] {
            assert!(
                validate_plugin_auth_url(ok_url).is_ok(),
                "expected allowed authUrl for {ok_url:?}"
            );
        }
        // Rejected authUrls
        for bad_url in [
            "",
            "http://example.com/oauth",
            "http://localhost.evil.com/oauth",
            "http://127.0.0.2/oauth",
            "http://localhost@evil.com/oauth",
            "http://user:pass@localhost:8080/oauth",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hi",
            "ftp://example.com/file",
            "https://example.com/\nline",
        ] {
            assert!(
                validate_plugin_auth_url(bad_url).is_err(),
                "expected rejected authUrl for {bad_url:?}"
            );
        }

        // Mode auto-selection and response parsing
        assert_eq!(
            plugin_auth_sign_in_mode_for_remote(false),
            "PLUGIN_AUTH_SIGN_IN_MODE_REDIRECT"
        );
        assert_eq!(
            plugin_auth_sign_in_mode_for_remote(true),
            "PLUGIN_AUTH_SIGN_IN_MODE_PASTE"
        );

        let parsed_local = parse_start_plugin_auth_sign_in_response(
            &json!({
                "authUrl": "https://auth.example.com/start",
                "accountId": "acct-1",
                "mode": "PLUGIN_AUTH_SIGN_IN_MODE_REDIRECT"
            }),
            false,
        )
        .unwrap();
        assert_eq!(parsed_local.mode, "redirect");
        assert_eq!(parsed_local.account_id.as_deref(), Some("acct-1"));

        // Zero-value omitted mode falls back to requested mode
        let parsed_remote = parse_start_plugin_auth_sign_in_response(
            &json!({
                "authUrl": "https://auth.example.com/start"
            }),
            true,
        )
        .unwrap();
        assert_eq!(parsed_remote.mode, "paste");

        // Unsafe authUrl in StartPluginAuthSignIn response is rejected
        assert!(
            parse_start_plugin_auth_sign_in_response(
                &json!({ "authUrl": "http://evil.example.com/phish" }),
                false,
            )
            .is_err()
        );

        // Secret validation never leaks secret text in error messages
        let secret_err = validate_plugin_auth_secret("super-secret\ntoken").unwrap_err();
        assert!(!secret_err.to_string().contains("super-secret"));
        assert!(validate_plugin_auth_secret("   ").is_err());
        assert_eq!(
            validate_plugin_auth_secret("  tok_123  ").unwrap(),
            "tok_123"
        );

        // SubmitPluginAuthSecret zero-value omission
        let submit_empty = parse_submit_plugin_auth_secret_response(&json!({})).unwrap();
        assert!(!submit_empty.connected);
        assert_eq!(submit_empty.account_id, None);
    }
}
