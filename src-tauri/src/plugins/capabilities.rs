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
