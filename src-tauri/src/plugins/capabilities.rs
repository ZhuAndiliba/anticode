use super::{
    manifest::{PluginManifest, load_and_validate_manifest, validate_plugin_id},
    store::{PluginHost, PluginStateEntry, PluginStatus},
};
use crate::{ssh, usage_analytics};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::path::Path;

pub const MAX_KV_FILE_BYTES: usize = 5 * 1024 * 1024;
const MAX_KV_KEY_LEN: usize = 256;
pub const CAPABILITY_BROWSER_OBSERVE: &str = "browser.observe";
pub const MAX_BROWSER_OBSERVE_CONSOLE_ERRORS: usize = 20;
const MAX_OBSERVE_URL_CHARS: usize = 512;
const MAX_OBSERVE_TITLE_CHARS: usize = 256;
const MAX_OBSERVE_CONSOLE_MSG_BYTES: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedHost {
    pub alias: String,
    pub label: String,
    pub kind: ssh::TargetKind,
    pub hostname: String,
    pub port: u16,
}

impl From<&ssh::Host> for SanitizedHost {
    fn from(host: &ssh::Host) -> Self {
        Self {
            alias: host.alias.clone(),
            label: host.label.clone(),
            kind: host.kind.clone(),
            hostname: host.hostname.clone(),
            port: host.port,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySummary {
    pub cached: bool,
    pub total_requests: usize,
    pub total_errors: usize,
    pub days: Vec<usage_analytics::UsageDayBucket>,
    pub active_streams: usize,
    pub connected_host_count: usize,
    pub updated_at_ms: i64,
}

impl TelemetrySummary {
    pub fn from_dashboard(
        data: &usage_analytics::UsageDashboardData,
        active_streams: usize,
        connected_host_count: usize,
    ) -> Self {
        Self {
            cached: true,
            total_requests: data.total_requests,
            total_errors: data.total_errors,
            days: data.days.clone(),
            active_streams,
            connected_host_count,
            updated_at_ms: data.updated_at_ms,
        }
    }
}

/// Verified capability execution context issued by `PermissionGuard`.
#[derive(Debug, Clone)]
pub struct AuthorizedPlugin {
    pub entry: PluginStateEntry,
    pub manifest: PluginManifest,
}

/// Enforces that a plugin exists, is enabled, has a valid manifest, declared `capability` in
/// `plugin.json`, and has been granted `capability` in host state.
pub struct PermissionGuard;

impl PermissionGuard {
    pub async fn verify(
        host: &PluginHost,
        plugin_id: &str,
        capability: &str,
    ) -> Result<AuthorizedPlugin> {
        validate_plugin_id(plugin_id)?;
        let cap = capability.trim();
        if cap.is_empty() {
            bail!("Capability name must not be empty.");
        }

        let Some(entry) = host.get_state_entry(plugin_id).await else {
            bail!("Plugin '{plugin_id}' is not registered.");
        };
        if entry.status != PluginStatus::Enabled {
            bail!(
                "Plugin '{plugin_id}' is not enabled (status: {:?}) and cannot invoke '{cap}'.",
                entry.status
            );
        }

        let manifest = load_and_validate_manifest(Path::new(&entry.root_path)).with_context(|| {
            format!("Plugin '{plugin_id}' manifest is invalid; capability '{cap}' denied.")
        })?;
        if manifest.id != plugin_id {
            bail!(
                "Plugin manifest id '{}' does not match registered id '{plugin_id}'.",
                manifest.id
            );
        }

        if !manifest.permissions.iter().any(|p| p == cap) {
            bail!(
                "Permission denied: plugin '{plugin_id}' did not declare '{cap}' in plugin.json."
            );
        }
        if !entry.granted_permissions.iter().any(|p| p == cap) {
            bail!(
                "Permission denied: plugin '{plugin_id}' has not been granted capability '{cap}'."
            );
        }

        Ok(AuthorizedPlugin { entry, manifest })
    }
}

/// Executes `storage.plugin` operations strictly scoped to `data/<plugin_id>/kv.json`.
pub async fn handle_storage_plugin(
    host: &PluginHost,
    plugin_id: &str,
    params: &Value,
) -> Result<Value> {
    let obj = params
        .as_object()
        .context("storage.plugin params must be a JSON object.")?;
    let op = obj
        .get("op")
        .and_then(Value::as_str)
        .context("storage.plugin requires string field 'op' (get|set|delete|list).")?;

    match op {
        "get" => {
            let key = validate_kv_key(obj.get("key").and_then(Value::as_str))?;
            let kv = host.read_kv_map(plugin_id).await?;
            match kv.get(key) {
                Some(val) => Ok(json!({
                    "key": key,
                    "value": val,
                    "exists": true,
                })),
                None => Ok(json!({
                    "key": key,
                    "value": Value::Null,
                    "exists": false,
                })),
            }
        }
        "set" => {
            let key = validate_kv_key(obj.get("key").and_then(Value::as_str))?;
            let value = obj.get("value").cloned().unwrap_or(Value::Null);
            host.mutate_kv_map(plugin_id, |kv| {
                kv.insert(key.to_owned(), value);
                Ok(())
            })
            .await?;
            Ok(json!({
                "ok": true,
                "key": key,
            }))
        }
        "delete" => {
            let key = validate_kv_key(obj.get("key").and_then(Value::as_str))?;
            let deleted = host
                .mutate_kv_map(plugin_id, |kv| Ok(kv.remove(key).is_some()))
                .await?;
            Ok(json!({
                "ok": true,
                "key": key,
                "deleted": deleted,
            }))
        }
        "list" => {
            let kv = host.read_kv_map(plugin_id).await?;
            let mut keys: Vec<&String> = kv.keys().collect();
            keys.sort();
            Ok(json!({
                "keys": keys,
            }))
        }
        other => bail!("Unsupported storage.plugin op '{other}': expected get, set, delete, or list."),
    }
}

fn validate_kv_key(key: Option<&str>) -> Result<&str> {
    let key = key.context("storage.plugin requires string field 'key'.")?;
    if key.is_empty() || key.len() > MAX_KV_KEY_LEN || key.contains('\0') {
        bail!("Invalid storage.plugin key: must be 1..={MAX_KV_KEY_LEN} bytes without NUL.");
    }
    Ok(key)
}

pub fn serialize_kv_with_limit(kv: &Map<String, Value>) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec_pretty(&Value::Object(kv.clone()))?;
    if bytes.len() > MAX_KV_FILE_BYTES {
        bail!(
            "Plugin KV storage limit exceeded: {} bytes exceeds maximum {} bytes (5 MiB).",
            bytes.len(),
            MAX_KV_FILE_BYTES
        );
    }
    Ok(bytes)
}

pub fn sanitize_hosts(hosts: &[ssh::Host]) -> Vec<SanitizedHost> {
    hosts.iter().map(SanitizedHost::from).collect()
}

/// Sanitized read-only metadata for a single browser tab exposed via `browser.observe`.
/// Never contains cookies, raw DOM text, CDP WS URLs, or MCP tokens.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserObserveTab {
    pub tab_id: String,
    pub title: String,
    pub url: String,
    pub active: bool,
    pub loading: bool,
    /// `"idle"` | `"aiControlling"` | `"humanTakeover"`
    pub control_state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserObserveConsoleError {
    pub seq: u64,
    pub level: String,
    pub message: String,
    pub ts_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BrowserObserveSummary {
    pub available: bool,
    #[serde(default)]
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_tab_id: Option<String>,
    #[serde(default)]
    pub tabs: Vec<BrowserObserveTab>,
    #[serde(default)]
    pub recent_console_errors: Vec<BrowserObserveConsoleError>,
    #[serde(default)]
    pub updated_at_ms: u64,
}

/// Strips userinfo, query parameters (tokens/OAuth codes), and fragments from URLs before
/// exposing them to plugins. Non-HTTP(S) schemes (e.g. `ws://`, `file://`, `chrome://`)
/// are redacted to prevent CDP WebSocket URL or local path leakage.
pub fn sanitize_observe_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.eq_ignore_ascii_case("about:blank") {
        return "about:blank".to_owned();
    }
    let Ok(mut parsed) = url::Url::parse(trimmed) else {
        return String::new();
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return "[redacted]".to_owned();
    }
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    let clean = parsed.to_string();
    truncate_chars(&clean, MAX_OBSERVE_URL_CHARS)
}

fn sanitize_observe_control_state(raw: &str) -> String {
    match raw.trim() {
        "aiControlling" => "aiControlling".to_owned(),
        "humanTakeover" => "humanTakeover".to_owned(),
        _ => "idle".to_owned(),
    }
}

fn redact_observe_secret_tokens(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while !rest.is_empty() {
        let lower = rest.to_ascii_lowercase();
        let hit = ["bearer ", "ws://", "wss://", "cookie:", "authorization:"]
            .iter()
            .filter_map(|needle| lower.find(needle).map(|idx| (idx, *needle)))
            .min_by_key(|(idx, _)| *idx);
        let Some((pos, needle)) = hit else {
            out.push_str(rest);
            break;
        };
        if needle == "ws://" || needle == "wss://" {
            out.push_str(&rest[..pos]);
            let after = &rest[pos..];
            let tok_len = after
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | '}' | ')'))
                .unwrap_or(after.len());
            out.push_str("[REDACTED_WS_URL]");
            rest = &after[tok_len..];
        } else {
            out.push_str(&rest[..pos + needle.len()]);
            let after = &rest[pos + needle.len()..];
            let trimmed_leading = after.len() - after.trim_start().len();
            out.push_str(&after[..trimmed_leading]);
            let mut value_part = &after[trimmed_leading..];
            if needle == "authorization:" {
                let lower_val = value_part.to_ascii_lowercase();
                for scheme in ["bearer ", "basic ", "token "] {
                    if lower_val.starts_with(scheme) {
                        let rest_after_scheme = &value_part[scheme.len()..];
                        let ws = rest_after_scheme.len() - rest_after_scheme.trim_start().len();
                        value_part = &rest_after_scheme[ws..];
                        break;
                    }
                }
            }
            let tok_len = value_part
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ',' | '}' | ';'))
                .unwrap_or(value_part.len());
            out.push_str("[REDACTED]");
            rest = &value_part[tok_len..];
        }
    }
    out
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push_str("...");
    out
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = text[..end].to_owned();
    out.push_str("...");
    out
}

/// Applies strict read-only sanitization and bounds to a `BrowserObserveSummary` snapshot.
pub fn sanitize_browser_observe_summary(raw: BrowserObserveSummary) -> BrowserObserveSummary {
    let tabs = raw
        .tabs
        .into_iter()
        .take(32)
        .map(|tab| BrowserObserveTab {
            tab_id: tab.tab_id,
            title: truncate_chars(
                &redact_observe_secret_tokens(&tab.title),
                MAX_OBSERVE_TITLE_CHARS,
            ),
            url: sanitize_observe_url(&tab.url),
            active: tab.active,
            loading: tab.loading,
            control_state: sanitize_observe_control_state(&tab.control_state),
        })
        .collect();

    let total_errs = raw.recent_console_errors.len();
    let skip_errs = total_errs.saturating_sub(MAX_BROWSER_OBSERVE_CONSOLE_ERRORS);
    let recent_console_errors = raw
        .recent_console_errors
        .into_iter()
        .skip(skip_errs)
        .map(|err| BrowserObserveConsoleError {
            seq: err.seq,
            level: match err.level.trim().to_ascii_lowercase().as_str() {
                "warn" | "warning" => "warn".to_owned(),
                _ => "error".to_owned(),
            },
            message: truncate_utf8_bytes(
                &redact_observe_secret_tokens(&err.message),
                MAX_OBSERVE_CONSOLE_MSG_BYTES,
            ),
            ts_ms: err.ts_ms,
        })
        .collect();

    BrowserObserveSummary {
        available: raw.available,
        running: raw.running,
        active_tab_id: raw.active_tab_id,
        tabs,
        recent_console_errors,
        updated_at_ms: raw.updated_at_ms,
    }
}

/// Executes the `browser.observe` plugin capability using an optional snapshot supplied by the
/// host. Gracefully degrades to `{ available: false, running: false, tabs: [], ... }` when
/// the browser subsystem is disabled or not yet running.
pub fn handle_browser_observe(snapshot: Option<BrowserObserveSummary>) -> Result<Value> {
    let sanitized = match snapshot {
        Some(raw) => sanitize_browser_observe_summary(raw),
        None => BrowserObserveSummary::default(),
    };
    Ok(serde_json::to_value(sanitized)?)
}
