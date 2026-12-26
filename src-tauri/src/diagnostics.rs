use crate::{
    files::run_remote_shell,
    ssh::{ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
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
            out.push(CustomItem {
                name: fm_name.unwrap_or_else(|| file_name.trim_end_matches(".disabled").to_owned()),
                kind: kind.to_owned(),
                path: path_str,
                description,
                enabled,
            });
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
            out.push(CustomItem {
                name: fm_name.unwrap_or(stem),
                kind: kind.to_owned(),
                path: path_str,
                description,
                enabled: !is_disabled,
            });
        }
    }
}

fn scan_plugins_dir(dir: &Path, seen_paths: &mut HashSet<String>, out: &mut Vec<CustomItem>) {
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
        let mut display_name = file_name.trim_end_matches(".disabled").to_owned();
        let mut description = String::new();
        let mut enabled = !file_name.ends_with(".disabled");

        for manifest_name in ["plugin.json", "package.json", "manifest.json"] {
            let manifest_path = path.join(manifest_name);
            if let Some(raw) = read_small_text(&manifest_path)
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
            {
                if let Some(n) = val
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    display_name = n.to_owned();
                }
                if let Some(d) = val
                    .get("description")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    description = truncate_text(d, MAX_DESC_CHARS);
                }
                if let Some(dis) = val.get("disabled").and_then(Value::as_bool) {
                    enabled = !dis;
                } else if let Some(en) = val.get("enabled").and_then(Value::as_bool) {
                    enabled = en;
                }
                break;
            }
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
        });
    }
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
            rules.push(CustomItem {
                name: label.to_owned(),
                kind: "rule".to_owned(),
                path: rule_file.to_string_lossy().into_owned(),
                description: desc,
                enabled: true,
            });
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

    let mut seen_plugins = HashSet::new();
    let mut plugins = Vec::new();
    for dir in [config_dir.join("plugins"), app_dir.join("plugins")] {
        scan_plugins_dir(&dir, &mut seen_plugins, &mut plugins);
    }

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
        if not os.path.isdir(full):
            continue
        pkey = os.path.realpath(full)
        if pkey in seen_plugins:
            continue
        seen_plugins.add(pkey)
        dname = fname[:-9] if fname.endswith(".disabled") else fname
        desc = ""
        enabled = not fname.endswith(".disabled")
        for mname in ("plugin.json", "package.json", "manifest.json"):
            raw = read_text(os.path.join(full, mname))
            if raw:
                try:
                    mv = json.loads(raw)
                    if isinstance(mv.get("name"), str) and mv["name"]:
                        dname = mv["name"]
                    if isinstance(mv.get("description"), str) and mv["description"]:
                        desc = trunc(mv["description"])
                    if isinstance(mv.get("disabled"), bool):
                        enabled = not mv["disabled"]
                    elif isinstance(mv.get("enabled"), bool):
                        enabled = mv["enabled"]
                except Exception:
                    pass
                break
        if not desc:
            rtxt = read_text(os.path.join(full, "README.md")) or read_text(os.path.join(full, "SKILL.md")) or ""
            _, desc = extract_md(rtxt)
        plugins.append({
            "name": dname,
            "kind": "plugin",
            "path": full,
            "description": desc,
            "enabled": enabled,
        })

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
for p in "$HOME/.gemini/$DATA_DIR/mcp_config.json" "$HOME/.gemini/config/mcp_config.json"; do
  if [ -f "$p" ]; then
    printf 'MCP_FILE:%s\n' "$p"
    base64 < "$p" | tr -d '\n'
    printf '\n'
  fi
done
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
      printf 'ITEM:%s\t%s\t%s\n' "$kind" "$target" "$rkey"
    done
  fi
done
for rfile in "$HOME/.gemini/config/GEMINI.md" "$HOME/.gemini/config/AGENTS.md" "$HOME/.gemini/GEMINI.md"; do
  if [ -f "$rfile" ]; then
    rkey="$(agd_realpath "$rfile")"
    printf 'ITEM:rule\t%s\t%s\n' "$rfile" "$rkey"
  fi
done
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
        } else if let Some(rest) = line.strip_prefix("ITEM:")
            && let Some((kind, path_and_key)) = rest.split_once('\t')
        {
            let (path, dedup_key) = match path_and_key.split_once('\t') {
                Some((p, k)) if !k.is_empty() => (p, k),
                _ => (path_and_key, path_and_key),
            };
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
            let item = CustomItem {
                name: clean_name,
                kind: kind.to_owned(),
                path: path.to_owned(),
                description: String::new(),
                enabled,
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
}
