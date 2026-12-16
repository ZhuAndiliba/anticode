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
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageStats {
    pub log_path: String,
    pub log_bytes: u64,
    pub cache_bytes: u64,
    pub snapshots_bytes: u64,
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
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() && kind == "skill" {
            let skill_md = path.join("SKILL.md");
            let doc_path = if skill_md.is_file() {
                skill_md
            } else {
                path.clone()
            };
            let path_str = doc_path.to_string_lossy().into_owned();
            if !seen_paths.insert(path_str.clone()) {
                continue;
            }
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
            let path_str = path.to_string_lossy().into_owned();
            if !seen_paths.insert(path_str.clone()) {
                continue;
            }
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
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        let path_str = path.to_string_lossy().into_owned();
        if !seen_paths.insert(path_str.clone()) {
            continue;
        }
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
        app_dir.join("skills"),
        app_dir.join("global_skills"),
        gemini.join("skills"),
    ] {
        scan_markdown_items(&dir, "skill", &mut seen_skills, &mut skills);
    }

    let mut seen_rules = HashSet::new();
    let mut rules = Vec::new();
    for dir in [app_dir.join("rules"), gemini.join("rules")] {
        scan_markdown_items(&dir, "rule", &mut seen_rules, &mut rules);
    }
    let gemini_md = gemini.join("GEMINI.md");
    if gemini_md.is_file() {
        let p = gemini_md.to_string_lossy().into_owned();
        if seen_rules.insert(p.clone()) {
            let (_, desc) = read_small_text(&gemini_md)
                .map(|c| extract_markdown_metadata(&c))
                .unwrap_or((None, String::new()));
            rules.push(CustomItem {
                name: "GEMINI.md".to_owned(),
                kind: "rule".to_owned(),
                path: p,
                description: desc,
                enabled: true,
            });
        }
    }

    let mut seen_workflows = HashSet::new();
    let mut workflows = Vec::new();
    for dir in [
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
            let script = r##"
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
                if doc in seen:
                    continue
                seen.add(doc)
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
                if full in seen:
                    continue
                seen.add(full)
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

skills = scan_md([os.path.join(app_dir, "skills"), os.path.join(app_dir, "global_skills"), os.path.join(gemini, "skills")], "skill")
rules = scan_md([os.path.join(app_dir, "rules"), os.path.join(gemini, "rules")], "rule")
gemini_md = os.path.join(gemini, "GEMINI.md")
if os.path.isfile(gemini_md):
    _, desc = extract_md(read_text(gemini_md) or "")
    rules.append({"name": "GEMINI.md", "kind": "rule", "path": gemini_md, "description": desc, "enabled": True})
workflows = scan_md([os.path.join(app_dir, "workflows"), os.path.join(app_dir, "global_workflows"), os.path.join(gemini, "workflows")], "workflow")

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
        if not os.path.isdir(full) or full in seen_plugins:
            continue
        seen_plugins.add(full)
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
for p in "$HOME/.gemini/$DATA_DIR/mcp_config.json" "$HOME/.gemini/config/mcp_config.json"; do
  if [ -f "$p" ]; then
    printf 'MCP_FILE:%s\n' "$p"
    base64 < "$p" | tr -d '\n'
    printf '\n'
  fi
done
for pair in \
  "skill:$HOME/.gemini/$DATA_DIR/skills" \
  "skill:$HOME/.gemini/skills" \
  "rule:$HOME/.gemini/$DATA_DIR/rules" \
  "rule:$HOME/.gemini/rules" \
  "workflow:$HOME/.gemini/$DATA_DIR/workflows" \
  "workflow:$HOME/.gemini/workflows" \
  "plugin:$HOME/.gemini/config/plugins" \
  "plugin:$HOME/.gemini/$DATA_DIR/plugins"; do
  kind="${pair%%:*}"
  dir="${pair#*:}"
  if [ -d "$dir" ]; then
    for entry in "$dir"/*; do
      [ -e "$entry" ] || continue
      printf 'ITEM:%s\t%s\n' "$kind" "$entry"
    done
  fi
done
"##;
            let (code, stdout, stderr) =
                run_remote_shell(&target.transport, script, &[&data_dir], None, DIAG_TIMEOUT)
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

pub(crate) fn parse_remote_customization_fallback(raw: &str) -> CustomizationInventory {
    let mut inv = CustomizationInventory::default();
    let mut seen_mcp = HashSet::new();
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
            && let Some((kind, path)) = rest.split_once('\t')
        {
            let file_name = path.rsplit('/').next().unwrap_or(path);
            let enabled = !file_name.ends_with(".disabled");
            let clean_name = file_name
                .trim_end_matches(".disabled")
                .trim_end_matches(".md")
                .trim_end_matches(".txt")
                .trim_end_matches(".mdc")
                .to_owned();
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
pub struct HtmlPreviewContent {
    pub path: String,
    pub name: String,
    pub html: String,
    pub raw_html: String,
    pub size_bytes: u64,
    pub inlined_assets: usize,
}

const MAX_INLINE_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_ARTIFACT_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_HTML_ASSET_BYTES: u64 = 4 * 1024 * 1024;
const MAX_HTML_TOTAL_ASSET_BYTES: u64 = 24 * 1024 * 1024;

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

fn inject_preview_csp(html: &str) -> String {
    const META: &str = r#"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:;">"#;
    let lower = html.to_ascii_lowercase();
    if let Some(head_idx) = lower.find("<head")
        && let Some(gt_rel) = lower[head_idx..].find('>')
    {
        let insert_at = head_idx + gt_rel + 1;
        let mut out = String::with_capacity(html.len() + META.len() + 2);
        out.push_str(&html[..insert_at]);
        out.push('\n');
        out.push_str(META);
        out.push_str(&html[insert_at..]);
        return out;
    }
    format!("{META}\n{html}")
}

fn resolve_local_asset_file(
    base_dir: &Path,
    asset_ref: &str,
    project_root: Option<&str>,
) -> Option<PathBuf> {
    let trimmed = asset_ref.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("data:")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("//")
        || trimmed.starts_with('#')
        || trimmed.starts_with("javascript:")
        || trimmed.starts_with("mailto:")
    {
        return None;
    }
    let clean = strip_file_uri_for_read(trimmed);
    let candidate = if clean.starts_with('/')
        || clean.starts_with("~/")
        || is_windows_drive_str(&clean)
    {
        expand_local_tilde(&clean).ok()?
    } else {
        base_dir.join(clean.replace('\\', "/"))
    };
    let canon = std::fs::canonicalize(&candidate).ok()?;
    if !canon.is_file() {
        return None;
    }
    let canon_str = canon.to_string_lossy().replace('\\', "/");
    let canon_str = canon_str.strip_prefix("//?/").unwrap_or(&canon_str);
    let base_canon = std::fs::canonicalize(base_dir).ok().map(|p| {
        let s = p.to_string_lossy().replace('\\', "/");
        s.strip_prefix("//?/").unwrap_or(&s).to_owned()
    });
    let in_base = base_canon
        .as_deref()
        .is_some_and(|b| is_inside_project_root(canon_str, b));
    let in_project = project_root.is_some_and(|p| {
        let p_canon = std::fs::canonicalize(p)
            .ok()
            .map(|c| {
                let s = c.to_string_lossy().replace('\\', "/");
                s.strip_prefix("//?/").unwrap_or(&s).to_owned()
            })
            .unwrap_or_else(|| p.replace('\\', "/"));
        is_inside_project_root(canon_str, &p_canon)
    });
    if in_base || in_project || is_brain_artifact_path(canon_str) {
        Some(canon)
    } else {
        None
    }
}

fn inline_css_urls(
    css: &str,
    base_dir: &Path,
    project_root: Option<&str>,
    budget_remaining: &mut u64,
    inlined: &mut usize,
) -> String {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(pos) = rest.to_ascii_lowercase().find("url(") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + 4..];
        let Some(end) = after.find(')') else {
            out.push_str(&rest[pos..]);
            return out;
        };
        let inner = after[..end].trim();
        let unquoted = inner
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| inner.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
            .unwrap_or(inner);
        let mut replaced = None;
        if let Some(asset_path) = resolve_local_asset_file(base_dir, unquoted, project_root) {
            let norm = asset_path.to_string_lossy().replace('\\', "/");
            if let Some(mime) = infer_image_mime(&norm)
                && let Ok(meta) = std::fs::metadata(&asset_path)
                && meta.len() <= MAX_HTML_ASSET_BYTES
                && meta.len() <= *budget_remaining
                && let Ok(bytes) = std::fs::read(&asset_path)
            {
                *budget_remaining = budget_remaining.saturating_sub(bytes.len() as u64);
                *inlined += 1;
                replaced = Some(format!(
                    "url(\"data:{mime};base64,{}\")",
                    STANDARD.encode(&bytes)
                ));
            }
        }
        if let Some(rep) = replaced {
            out.push_str(&rep);
        } else {
            out.push_str(&rest[pos..pos + 4 + end + 1]);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

fn extract_html_attr<'a>(tag: &'a str, attr: &str) -> Option<(usize, usize, &'a str)> {
    let lower = tag.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let Some(found) = lower[i..].find(attr) else {
            break;
        };
        let start = i + found;
        let before_ok = start == 0 || bytes[start - 1].is_ascii_whitespace();
        let after_name = start + attr.len();
        if !before_ok || after_name >= bytes.len() {
            i = start + 1;
            continue;
        }
        let mut j = after_name;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() || bytes[j] != b'=' {
            i = start + 1;
            continue;
        }
        j += 1;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() {
            return None;
        }
        let quote = bytes[j];
        if quote == b'"' || quote == b'\'' {
            let val_start = j + 1;
            let rel_end = tag[val_start..].find(quote as char)?;
            return Some((
                val_start,
                val_start + rel_end,
                &tag[val_start..val_start + rel_end],
            ));
        }
        let val_start = j;
        let mut val_end = j;
        while val_end < bytes.len()
            && !bytes[val_end].is_ascii_whitespace()
            && bytes[val_end] != b'>'
        {
            val_end += 1;
        }
        return Some((val_start, val_end, &tag[val_start..val_end]));
    }
    None
}

fn inline_local_html_assets(
    raw_html: &str,
    base_dir: &Path,
    project_root: Option<&str>,
) -> (String, usize) {
    let mut budget = MAX_HTML_TOTAL_ASSET_BYTES;
    let mut inlined = 0usize;
    let mut out = String::with_capacity(raw_html.len());
    let mut cursor = 0usize;
    let bytes = raw_html.as_bytes();

    while cursor < bytes.len() {
        let Some(lt_rel) = raw_html[cursor..].find('<') else {
            out.push_str(&raw_html[cursor..]);
            break;
        };
        let lt = cursor + lt_rel;
        out.push_str(&raw_html[cursor..lt]);
        let Some(gt_rel) = raw_html[lt..].find('>') else {
            out.push_str(&raw_html[lt..]);
            break;
        };
        let gt = lt + gt_rel;
        let tag = &raw_html[lt..=gt];
        let tag_lower = tag.to_ascii_lowercase();

        if tag_lower.starts_with("<img")
            && tag.as_bytes().get(4).is_some_and(|b| b.is_ascii_whitespace())
        {
            if let Some((vs, ve, val)) = extract_html_attr(tag, "src")
                && let Some(asset_path) = resolve_local_asset_file(base_dir, val, project_root)
            {
                let norm = asset_path.to_string_lossy().replace('\\', "/");
                if let Some(mime) = infer_image_mime(&norm)
                    && let Ok(meta) = std::fs::metadata(&asset_path)
                    && meta.len() <= MAX_HTML_ASSET_BYTES
                    && meta.len() <= budget
                    && let Ok(data) = std::fs::read(&asset_path)
                {
                    budget = budget.saturating_sub(data.len() as u64);
                    inlined += 1;
                    out.push_str(&tag[..vs]);
                    out.push_str("data:");
                    out.push_str(mime);
                    out.push_str(";base64,");
                    out.push_str(&STANDARD.encode(&data));
                    out.push_str(&tag[ve..]);
                    cursor = gt + 1;
                    continue;
                }
            }
        } else if tag_lower.starts_with("<link")
            && tag.as_bytes().get(5).is_some_and(|b| b.is_ascii_whitespace())
            && tag_lower.contains("stylesheet")
            && let Some((_, _, href)) = extract_html_attr(tag, "href")
            && let Some(asset_path) = resolve_local_asset_file(base_dir, href, project_root)
            && let Ok(meta) = std::fs::metadata(&asset_path)
            && meta.len() <= MAX_HTML_ASSET_BYTES
            && meta.len() <= budget
            && let Ok(css_raw) = std::fs::read_to_string(&asset_path)
        {
            budget = budget.saturating_sub(css_raw.len() as u64);
            inlined += 1;
            let css_dir = asset_path.parent().unwrap_or(base_dir);
            let css_inlined =
                inline_css_urls(&css_raw, css_dir, project_root, &mut budget, &mut inlined);
            out.push_str("<style>\n");
            out.push_str(&css_inlined);
            out.push_str("\n</style>");
            cursor = gt + 1;
            continue;
        } else if tag_lower.starts_with("<script")
            && tag.as_bytes().get(7).is_some_and(|b| b.is_ascii_whitespace())
            && let Some((_, _, src)) = extract_html_attr(tag, "src")
            && let Some(asset_path) = resolve_local_asset_file(base_dir, src, project_root)
            && let Ok(meta) = std::fs::metadata(&asset_path)
            && meta.len() <= MAX_HTML_ASSET_BYTES
            && meta.len() <= budget
            && let Ok(js_raw) = std::fs::read_to_string(&asset_path)
        {
            let after_open = &raw_html[gt + 1..];
            let close_len = after_open
                .to_ascii_lowercase()
                .find("</script>")
                .map(|p| p + "</script>".len());
            if let Some(clen) = close_len {
                budget = budget.saturating_sub(js_raw.len() as u64);
                inlined += 1;
                out.push_str("<script>\n");
                out.push_str(&js_raw.replace("</script>", "<\\/script>"));
                out.push_str("\n</script>");
                cursor = gt + 1 + clen;
                continue;
            }
        }

        out.push_str(tag);
        cursor = gt + 1;
    }

    let final_html = inline_css_urls(&out, base_dir, project_root, &mut budget, &mut inlined);
    (inject_preview_csp(&final_html), inlined)
}

pub async fn read_html_preview(
    target: &ResolvedTarget,
    raw_path: &str,
    project: Option<&str>,
) -> Result<HtmlPreviewContent> {
    let valid_path = resolve_and_validate_html_path(raw_path, project)?;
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
            let proj_owned = project.map(str::to_owned);
            tokio::task::spawn_blocking(move || -> Result<HtmlPreviewContent> {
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
                let base_dir = local_path.parent().unwrap_or_else(|| Path::new("."));
                let (html, inlined_assets) =
                    inline_local_html_assets(&raw_html, base_dir, proj_owned.as_deref());
                Ok(HtmlPreviewContent {
                    path: valid_owned,
                    name: name_owned,
                    html,
                    raw_html,
                    size_bytes,
                    inlined_assets,
                })
            })
            .await
            .context("read_html_preview worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let proj_arg = project.unwrap_or("");
            let script = r##"
p="$1"
proj="$2"
case "$p" in
  "~/"*) p="$HOME/${p#\~/}" ;;
esac
if [ ! -f "$p" ]; then
  printf 'ERR:NOT_FOUND\n'
  exit 0
fi
if command -v python3 >/dev/null 2>&1; then
  exec python3 - "$p" "$proj" <<'PYEOF'
import base64, json, os, re, sys

html_path = os.path.realpath(sys.argv[1])
proj_raw = sys.argv[2].strip()
proj_real = os.path.realpath(os.path.expanduser(proj_raw)) if proj_raw else ""
base_dir = os.path.dirname(html_path)

sz = os.path.getsize(html_path)
if sz > 2 * 1024 * 1024:
    print(f"ERR:TOO_LARGE:{sz}")
    sys.exit(0)

with open(html_path, "r", encoding="utf-8", errors="replace") as f:
    raw_html = f.read()

MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
}
budget = 24 * 1024 * 1024
inlined = 0

def is_allowed(real_p):
    norm = real_p.replace("\\", "/")
    if "/.gemini/" in norm and "/brain/" in norm:
        return True
    for root in (base_dir, proj_real):
        if root:
            r = root.rstrip("/")
            if norm == r or norm.startswith(r + "/"):
                return True
    return False

def resolve_asset(ref, cur_dir):
    ref = (ref or "").strip()
    if not ref or ref.startswith(("data:", "http://", "https://", "//", "#", "javascript:", "mailto:")):
        return None
    ref = ref.split("#", 1)[0].split("?", 1)[0]
    if ref.startswith("file://"):
        ref = ref[7:]
    cand = os.path.expanduser(ref) if (ref.startswith("/") or ref.startswith("~/")) else os.path.join(cur_dir, ref)
    real_p = os.path.realpath(cand)
    if not os.path.isfile(real_p) or not is_allowed(real_p):
        return None
    return real_p

def load_img_data_url(real_p):
    global budget, inlined
    ext = os.path.splitext(real_p)[1].lower()
    mime = MIME.get(ext)
    if not mime:
        return None
    fsize = os.path.getsize(real_p)
    if fsize > 4 * 1024 * 1024 or fsize > budget:
        return None
    with open(real_p, "rb") as f:
        data = f.read()
    budget -= len(data)
    inlined += 1
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"

def inline_css(css_text, cur_dir):
    def repl(m):
        raw_u = m.group(1).strip().strip('"').strip("'")
        ap = resolve_asset(raw_u, cur_dir)
        if not ap:
            return m.group(0)
        du = load_img_data_url(ap)
        return f'url("{du}")' if du else m.group(0)
    return re.sub(r'url\(([^)]+)\)', repl, css_text, flags=re.IGNORECASE)

def repl_img(m):
    tag = m.group(0)
    def repl_src(sm):
        q = sm.group(1) or '"'
        val = sm.group(2)
        ap = resolve_asset(val, base_dir)
        if not ap:
            return sm.group(0)
        du = load_img_data_url(ap)
        return f'src={q}{du}{q}' if du else sm.group(0)
    return re.sub(r'\bsrc\s*=\s*(["\'])(.*?)\1', repl_src, tag, count=1, flags=re.IGNORECASE | re.DOTALL)

def repl_link(m):
    global budget, inlined
    tag = m.group(0)
    if "stylesheet" not in tag.lower():
        return tag
    hm = re.search(r'\bhref\s*=\s*(["\'])(.*?)\1', tag, flags=re.IGNORECASE | re.DOTALL)
    if not hm:
        return tag
    ap = resolve_asset(hm.group(2), base_dir)
    if not ap:
        return tag
    fsize = os.path.getsize(ap)
    if fsize > 4 * 1024 * 1024 or fsize > budget:
        return tag
    with open(ap, "r", encoding="utf-8", errors="replace") as f:
        css_raw = f.read()
    budget -= len(css_raw.encode("utf-8"))
    inlined += 1
    return "<style>\n" + inline_css(css_raw, os.path.dirname(ap)) + "\n</style>"

def repl_script(m):
    global budget, inlined
    tag = m.group(1)
    sm = re.search(r'\bsrc\s*=\s*(["\'])(.*?)\1', tag, flags=re.IGNORECASE | re.DOTALL)
    if not sm:
        return m.group(0)
    ap = resolve_asset(sm.group(2), base_dir)
    if not ap:
        return m.group(0)
    fsize = os.path.getsize(ap)
    if fsize > 4 * 1024 * 1024 or fsize > budget:
        return m.group(0)
    with open(ap, "r", encoding="utf-8", errors="replace") as f:
        js_raw = f.read()
    budget -= len(js_raw.encode("utf-8"))
    inlined += 1
    return "<script>\n" + js_raw.replace("</script>", "<\\/script>") + "\n</script>"

html = re.sub(r'<img\b[^>]*>', repl_img, raw_html, flags=re.IGNORECASE | re.DOTALL)
html = re.sub(r'<link\b[^>]*>', repl_link, html, flags=re.IGNORECASE | re.DOTALL)
html = re.sub(r'(<script\b[^>]*>)\s*</script>', repl_script, html, flags=re.IGNORECASE | re.DOTALL)
html = inline_css(html, base_dir)

csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; font-src data:;">'
hm = re.search(r'<head\b[^>]*>', html, flags=re.IGNORECASE)
if hm:
    html = html[:hm.end()] + "\n" + csp + html[hm.end():]
else:
    html = csp + "\n" + html

print("JSON:" + json.dumps({
    "html": html,
    "rawHtml": raw_html,
    "sizeBytes": sz,
    "inlinedAssets": inlined,
}))
PYEOF
fi
sz=$(stat -c '%s' -- "$p" 2>/dev/null || wc -c < "$p" | tr -d ' ')
printf 'RAW:%s\n' "${sz:-0}"
head -c 2097152 -- "$p"
"##;
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&valid_path, proj_arg],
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
            if let Some(json_str) = stdout.strip_prefix("JSON:") {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct RemoteHtmlPayload {
                    html: String,
                    raw_html: String,
                    size_bytes: u64,
                    inlined_assets: usize,
                }
                let parsed: RemoteHtmlPayload = serde_json::from_str(json_str.trim())
                    .context("解析远端 HTML 预览结果失败")?;
                return Ok(HtmlPreviewContent {
                    path: valid_path,
                    name,
                    html: parsed.html,
                    raw_html: parsed.raw_html,
                    size_bytes: parsed.size_bytes,
                    inlined_assets: parsed.inlined_assets,
                });
            }
            if let Some(rest) = stdout.strip_prefix("RAW:") {
                let (header, body) = rest
                    .split_once('\n')
                    .ok_or_else(|| anyhow::anyhow!("远端 HTML 输出格式异常"))?;
                let size_bytes = header.trim().parse::<u64>().unwrap_or(body.len() as u64);
                return Ok(HtmlPreviewContent {
                    path: valid_path,
                    name,
                    html: inject_preview_csp(body),
                    raw_html: body.to_owned(),
                    size_bytes,
                    inlined_assets: 0,
                });
            }
            bail!("远端 HTML 预览返回了意外格式");
        }
    }
}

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

fn resolve_local_customization_path(home: &Path, data_dir: &str, raw: &str) -> Result<PathBuf> {
    let valid = validate_customization_rel_or_abs(raw)?;
    if valid == "mcp_config" {
        let primary = home.join(".gemini").join(data_dir).join("mcp_config.json");
        if primary.exists() {
            return Ok(primary);
        }
        let fallback = home.join(".gemini").join("config").join("mcp_config.json");
        if fallback.exists() {
            return Ok(fallback);
        }
        return Ok(primary);
    }
    if valid == "gemini_md" {
        return Ok(home.join(".gemini").join("GEMINI.md"));
    }
    if let Some(rest) = valid.strip_prefix("~/") {
        return Ok(home.join(rest));
    }
    Ok(PathBuf::from(valid))
}

fn remote_rel_or_abs_expr(data_dir: &str, raw: &str) -> Result<String> {
    let valid = validate_customization_rel_or_abs(raw)?;
    if valid == "mcp_config" {
        return Ok(format!("~/.gemini/{data_dir}/mcp_config.json"));
    }
    if valid == "gemini_md" {
        return Ok("~/.gemini/GEMINI.md".to_owned());
    }
    Ok(valid)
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
            let resolved = resolve_local_customization_path(&home, &data_dir, &validated)?;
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
                meta.len() <= MAX_CONFIG_BYTES,
                "Customization file exceeds 4 MiB safety limit."
            );
            fs::read_to_string(&resolved)
                .await
                .with_context(|| format!("Reading {}", resolved.display()))
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let spec = remote_rel_or_abs_expr(&data_dir, &validated)?;
            let script = r#"
spec="$1"
case "$spec" in
  "~/"*) target="$HOME/${spec#~/}" ;;
  *) target="$spec" ;;
esac
if [ "$spec" = "__MCP__" ]; then
  if [ -f "$HOME/.gemini/$2/mcp_config.json" ]; then
    target="$HOME/.gemini/$2/mcp_config.json"
  elif [ -f "$HOME/.gemini/config/mcp_config.json" ]; then
    target="$HOME/.gemini/config/mcp_config.json"
  else
    exit 3
  fi
fi
if [ ! -f "$target" ]; then exit 3; fi
base64 < "$target"
"#;
            let arg0 = if validated == "mcp_config" {
                "__MCP__".to_owned()
            } else {
                spec
            };
            let (rc, out, err) = run_remote_shell(
                &target.transport,
                script,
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
            let resolved = resolve_local_customization_path(&home, &data_dir, &validated)?;
            write_atomic_local(&resolved, content).await?;
            Ok(resolved.to_string_lossy().into_owned())
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let spec = remote_rel_or_abs_expr(&data_dir, &validated)?;
            let script = r#"
spec="$1"
case "$spec" in
  "~/"*) target="$HOME/${spec#~/}" ;;
  *) target="$spec" ;;
esac
if [ "$spec" = "__MCP__" ]; then
  if [ -f "$HOME/.gemini/$2/mcp_config.json" ]; then
    target="$HOME/.gemini/$2/mcp_config.json"
  elif [ -f "$HOME/.gemini/config/mcp_config.json" ]; then
    target="$HOME/.gemini/config/mcp_config.json"
  else
    target="$HOME/.gemini/$2/mcp_config.json"
  fi
fi
dir="$(dirname -- "$target")"
mkdir -p -- "$dir"
tmp="${target}.agd-tmp-$$"
if base64 -d > "$tmp" && mv -f -- "$tmp" "$target"; then
  printf '%s' "$target"
  exit 0
fi
rm -f -- "$tmp"
exit 1
"#;
            let arg0 = if validated == "mcp_config" {
                "__MCP__".to_owned()
            } else {
                spec
            };
            let encoded = STANDARD.encode(content.as_bytes());
            let (rc, out, err) = run_remote_shell(
                &target.transport,
                script,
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
        });
    }

    if cmd.starts_with("http://") || cmd.starts_with("https://") {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .build()
            .context("Creating HTTP probe client")?;
        let resp = client.head(cmd).send().await;
        let latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        return match resp {
            Ok(r) => Ok(McpProbeResult {
                ok: r.status().as_u16() < 500,
                resolved_path: cmd.to_owned(),
                message: format!("HTTP 端点可达（状态码 {}）", r.status().as_u16()),
                latency_ms,
            }),
            Err(err) => Ok(McpProbeResult {
                ok: false,
                resolved_path: cmd.to_owned(),
                message: format!("HTTP 端点不可达：{err}"),
                latency_ms,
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
                    })
                }
                Ok(_) => Ok(McpProbeResult {
                    ok: false,
                    resolved_path: String::new(),
                    message: format!("本机 PATH 中未找到命令 '{cmd}'"),
                    latency_ms,
                }),
                Err(err) => Ok(McpProbeResult {
                    ok: false,
                    resolved_path: String::new(),
                    message: format!("探测命令失败：{err}"),
                    latency_ms,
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
    let dir = app_data_dir.to_path_buf();
    let log_owned = log_path.map(Path::to_path_buf);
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
        let total_bytes = log_bytes
            .saturating_add(cache_bytes)
            .saturating_add(snapshots_bytes);
        StorageStats {
            log_path: log_owned
                .as_deref()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default(),
            log_bytes,
            cache_bytes,
            snapshots_bytes,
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
    fn validates_and_inlines_local_html_preview_assets() {
        let dir = std::env::temp_dir().join(format!("agd-html-preview-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir_str = dir.to_string_lossy().replace('\\', "/");

        let html_file = dir.join("index.html");
        let img_file = dir.join("icon.png");
        let css_file = dir.join("style.css");
        std::fs::write(&img_file, b"\x89PNG\r\n\x1a\nfake").unwrap();
        std::fs::write(&css_file, "body { background: url('icon.png'); }").unwrap();
        std::fs::write(
            &html_file,
            "<!doctype html><html><head><link rel=\"stylesheet\" href=\"style.css\"></head><body><img src=\"icon.png\"></body></html>",
        )
        .unwrap();

        let valid = resolve_and_validate_html_path("index.html", Some(&dir_str)).unwrap();
        assert!(valid.ends_with("/index.html"));
        assert!(resolve_and_validate_html_path("/etc/index.html", Some(&dir_str)).is_err());
        assert!(resolve_and_validate_html_path("notes.md", Some(&dir_str)).is_err());
        assert!(resolve_and_validate_html_path("../evil.html", Some(&dir_str)).is_err());

        let raw = std::fs::read_to_string(&html_file).unwrap();
        let (bundled, count) = inline_local_html_assets(&raw, &dir, Some(&dir_str));
        assert!(count >= 2);
        assert!(bundled.contains("Content-Security-Policy"));
        assert!(bundled.contains("data:image/png;base64,"));
        assert!(bundled.contains("<style>"));

        std::fs::remove_dir_all(dir).unwrap();
    }
}
