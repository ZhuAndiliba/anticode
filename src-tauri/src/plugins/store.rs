use super::{
    capabilities::{TelemetrySummary, serialize_kv_with_limit},
    manifest::{
        PluginManifest, load_and_validate_manifest, validate_plugin_id, validate_settings_patch,
    },
    protocol::plugin_base_url,
    registry::{
        DEFAULT_PLUGIN_REGISTRY_URL, OFFICIAL_PLUGIN_PUBKEYS, validate_remote_https_url,
        verify_local_sibling_signature,
    },
};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::Read,
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;
use uuid::Uuid;

const STATE_FILE_VERSION: u32 = 1;
const MAX_ARCHIVE_FILES: usize = 2_000;
const MAX_ARCHIVE_UNPACKED_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginSource {
    Installed,
    Dev,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginStatus {
    Enabled,
    Disabled,
    Uninstalled,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginInfo {
    pub id: String,
    pub name: String,
    pub version: String,
    pub api_version: u32,
    pub min_host_version: Option<String>,
    pub description: Option<String>,
    pub category: Option<String>,
    pub source: PluginSource,
    pub trusted: bool,
    pub status: PluginStatus,
    pub root_path: String,
    pub base_url: String,
    pub entry_frontend: String,
    pub permissions: Vec<String>,
    pub granted_permissions: Vec<String>,
    pub contributes: Value,
    pub manifest_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStateEntry {
    pub id: String,
    pub source: PluginSource,
    pub trusted: bool,
    pub status: PluginStatus,
    pub root_path: String,
    #[serde(default)]
    pub granted_permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct InstallOptions {
    pub trusted: bool,
    pub expected_id: Option<String>,
    pub expected_version: Option<String>,
    pub granted_permissions: Option<Vec<String>>,
    pub check_sibling_signature: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PackagePreview {
    pub id: String,
    pub name: String,
    pub version: String,
    pub api_version: u32,
    pub min_host_version: Option<String>,
    pub description: Option<String>,
    pub category: Option<String>,
    pub permissions: Vec<String>,
    pub trusted: bool,
    pub already_installed: bool,
    pub installed_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginRegistryCacheFile {
    registry_url: String,
    payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginStateFile {
    #[serde(default = "default_state_version")]
    version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    registry_url: Option<String>,
    #[serde(default)]
    plugins: BTreeMap<String, PluginStateEntry>,
}

impl Default for PluginStateFile {
    fn default() -> Self {
        Self {
            version: STATE_FILE_VERSION,
            registry_url: None,
            plugins: BTreeMap::new(),
        }
    }
}

fn default_state_version() -> u32 {
    STATE_FILE_VERSION
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn dedup_preserve_order(items: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item.clone());
        }
    }
    out
}

struct StagingCleanupGuard(PathBuf);

impl Drop for StagingCleanupGuard {
    fn drop(&mut self) {
        if self.0.exists() {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

pub struct PluginHost {
    base_dir: PathBuf,
    io_lock: Mutex<()>,
    telemetry_cache: std::sync::Mutex<Option<TelemetrySummary>>,
}

impl PluginHost {
    pub fn new(base_dir: PathBuf) -> Self {
        Self {
            base_dir,
            io_lock: Mutex::new(()),
            telemetry_cache: std::sync::Mutex::new(None),
        }
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    pub fn state_path(&self) -> PathBuf {
        self.base_dir.join("state.json")
    }

    pub fn installed_dir(&self) -> PathBuf {
        self.base_dir.join("installed")
    }

    pub fn data_dir(&self) -> PathBuf {
        self.base_dir.join("data")
    }

    pub fn staging_dir(&self) -> PathBuf {
        self.base_dir.join("staging")
    }

    pub fn registry_cache_path(&self) -> PathBuf {
        self.base_dir.join("registry-cache.json")
    }

    pub async fn get_registry_url(&self) -> Result<String> {
        let _guard = self.io_lock.lock().await;
        let state = self.load_state_sync()?;
        Ok(state
            .registry_url
            .filter(|u| !u.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_PLUGIN_REGISTRY_URL.to_owned()))
    }

    pub async fn set_registry_url(&self, registry_url: Option<String>) -> Result<String> {
        let normalized = match registry_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => {
                let valid = validate_remote_https_url(raw, "插件源")?;
                if valid == DEFAULT_PLUGIN_REGISTRY_URL {
                    None
                } else {
                    Some(valid)
                }
            }
            None => None,
        };

        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;
        let mut state = self.load_state_sync()?;
        state.registry_url = normalized.clone();
        self.save_state_sync(&state)?;
        Ok(normalized.unwrap_or_else(|| DEFAULT_PLUGIN_REGISTRY_URL.to_owned()))
    }

    pub async fn save_registry_cache(&self, registry_url: &str, raw_json: &[u8]) -> Result<()> {
        let _guard = self.io_lock.lock().await;
        let payload = String::from_utf8(raw_json.to_vec())
            .context("插件索引缓存内容不是有效 UTF-8。")?;
        let cache = PluginRegistryCacheFile {
            registry_url: registry_url.to_owned(),
            payload,
        };
        let bytes = serde_json::to_vec_pretty(&cache)?;
        atomic_write_sync(&self.registry_cache_path(), &bytes)
    }

    pub async fn load_registry_cache(&self) -> Option<(String, Vec<u8>)> {
        let _guard = self.io_lock.lock().await;
        let bytes = std::fs::read(self.registry_cache_path()).ok()?;
        let cache: PluginRegistryCacheFile = serde_json::from_slice(&bytes).ok()?;
        Some((cache.registry_url, cache.payload.into_bytes()))
    }

    pub fn plugin_data_dir(&self, plugin_id: &str) -> PathBuf {
        self.data_dir().join(plugin_id)
    }

    pub fn plugin_settings_path(&self, plugin_id: &str) -> PathBuf {
        self.plugin_data_dir(plugin_id).join("settings.json")
    }

    pub fn plugin_kv_path(&self, plugin_id: &str) -> PathBuf {
        self.plugin_data_dir(plugin_id).join("kv.json")
    }

    pub fn record_telemetry_summary(&self, summary: TelemetrySummary) {
        if let Ok(mut guard) = self.telemetry_cache.lock() {
            *guard = Some(summary);
        }
    }

    pub fn read_telemetry_summary(
        &self,
        active_streams: usize,
        connected_host_count: usize,
    ) -> TelemetrySummary {
        let cached = self
            .telemetry_cache
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        match cached {
            Some(mut summary) => {
                summary.active_streams = active_streams;
                summary.connected_host_count = connected_host_count;
                summary
            }
            None => TelemetrySummary {
                cached: false,
                total_requests: 0,
                total_errors: 0,
                days: Vec::new(),
                active_streams,
                connected_host_count,
                updated_at_ms: 0,
            },
        }
    }

    fn ensure_layout_sync(&self) -> Result<()> {
        std::fs::create_dir_all(self.installed_dir())?;
        std::fs::create_dir_all(self.data_dir())?;
        std::fs::create_dir_all(self.staging_dir())?;
        Ok(())
    }

    fn load_state_sync(&self) -> Result<PluginStateFile> {
        let path = self.state_path();
        match std::fs::read(&path) {
            Ok(bytes) => {
                let parsed: PluginStateFile = serde_json::from_slice(&bytes)
                    .with_context(|| format!("Invalid plugin state file: {}", path.display()))?;
                Ok(parsed)
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(PluginStateFile::default()),
            Err(err) => Err(err).with_context(|| format!("Failed to read {}", path.display())),
        }
    }

    fn save_state_sync(&self, state: &PluginStateFile) -> Result<()> {
        std::fs::create_dir_all(&self.base_dir)?;
        let bytes = serde_json::to_vec_pretty(state)?;
        atomic_write_sync(&self.state_path(), &bytes)
    }

    /// Merges `state.json` entries with any untracked directories present under `installed/`.
    fn effective_entries_sync(&self, state: &PluginStateFile) -> BTreeMap<String, PluginStateEntry> {
        let mut entries = state.plugins.clone();
        if let Ok(read_dir) = std::fs::read_dir(self.installed_dir()) {
            for item in read_dir.flatten() {
                let path = item.path();
                if !path.is_dir() {
                    continue;
                }
                let Some(dir_name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if validate_plugin_id(dir_name).is_err() || entries.contains_key(dir_name) {
                    continue;
                }
                entries.insert(
                    dir_name.to_owned(),
                    PluginStateEntry {
                        id: dir_name.to_owned(),
                        source: PluginSource::Installed,
                        trusted: false,
                        status: PluginStatus::Disabled,
                        root_path: path.to_string_lossy().into_owned(),
                        granted_permissions: Vec::new(),
                        installed_at_ms: None,
                        updated_at_ms: None,
                    },
                );
            }
        }
        entries
    }

    pub async fn get_state_entry(&self, plugin_id: &str) -> Option<PluginStateEntry> {
        let _guard = self.io_lock.lock().await;
        let state = self.load_state_sync().ok()?;
        self.effective_entries_sync(&state).remove(plugin_id)
    }

    pub async fn list_plugins(&self) -> Result<Vec<InstalledPluginInfo>> {
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;
        let state = self.load_state_sync()?;
        let entries = self.effective_entries_sync(&state);
        let mut out = Vec::with_capacity(entries.len());
        for (_, entry) in entries {
            out.push(build_plugin_info(&entry));
        }
        Ok(out)
    }

    pub async fn inspect_package(&self, package_path: &Path) -> Result<PackagePreview> {
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;

        if !package_path.is_file() {
            bail!(
                "Plugin package file does not exist: {}",
                package_path.display()
            );
        }

        let trusted = verify_local_sibling_signature(package_path, OFFICIAL_PLUGIN_PUBKEYS)?;

        let stage_id = Uuid::new_v4().to_string();
        let stage_root = self.staging_dir().join(format!("inspect-{stage_id}"));
        std::fs::create_dir_all(&stage_root)?;
        let _cleanup = StagingCleanupGuard(stage_root.clone());

        unpack_zip_safely(package_path, &stage_root)?;
        let package_root = locate_package_root(&stage_root)?;
        let manifest = load_and_validate_manifest(&package_root)?;

        let state = self.load_state_sync()?;
        let entries = self.effective_entries_sync(&state);
        let existing = entries.get(&manifest.id);
        let installed_version = existing.and_then(|entry| {
            load_and_validate_manifest(Path::new(&entry.root_path))
                .ok()
                .map(|m| m.version)
        });

        Ok(PackagePreview {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            api_version: manifest.api_version,
            min_host_version: manifest.min_host_version,
            description: manifest.description,
            category: manifest.category,
            permissions: dedup_preserve_order(&manifest.permissions),
            trusted,
            already_installed: existing.is_some(),
            installed_version,
        })
    }

    pub async fn install_package(&self, package_path: &Path) -> Result<InstalledPluginInfo> {
        self.install_package_with_options(
            package_path,
            InstallOptions {
                check_sibling_signature: true,
                ..Default::default()
            },
        )
        .await
    }

    pub async fn install_package_with_options(
        &self,
        package_path: &Path,
        options: InstallOptions,
    ) -> Result<InstalledPluginInfo> {
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;

        if !package_path.is_file() {
            bail!(
                "Plugin package file does not exist: {}",
                package_path.display()
            );
        }

        let trusted = if options.trusted {
            true
        } else if options.check_sibling_signature {
            verify_local_sibling_signature(package_path, OFFICIAL_PLUGIN_PUBKEYS)?
        } else {
            false
        };

        let stage_id = Uuid::new_v4().to_string();
        let stage_root = self.staging_dir().join(&stage_id);
        std::fs::create_dir_all(&stage_root)?;
        let _cleanup = StagingCleanupGuard(stage_root.clone());

        unpack_zip_safely(package_path, &stage_root)?;
        let package_root = locate_package_root(&stage_root)?;
        let manifest = load_and_validate_manifest(&package_root)?;

        if let Some(expected_id) = options
            .expected_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && manifest.id != expected_id
        {
            bail!(
                "插件包内的 ID '{}' 与预期 '{}' 不一致，已拒绝安装。",
                manifest.id,
                expected_id
            );
        }
        if let Some(expected_ver) = options
            .expected_version
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && manifest.version != expected_ver
        {
            bail!(
                "插件包内的版本 '{}' 与预期 '{}' 不一致，已拒绝安装。",
                manifest.version,
                expected_ver
            );
        }

        let target_dir = self.installed_dir().join(&manifest.id);
        let backup_dir = self.staging_dir().join(format!("backup-{stage_id}"));
        let had_existing = target_dir.exists();
        if had_existing {
            move_dir_with_fallback(&target_dir, &backup_dir)?;
        }

        if let Err(err) = move_dir_with_fallback(&package_root, &target_dir) {
            if had_existing && backup_dir.exists() {
                let _ = move_dir_with_fallback(&backup_dir, &target_dir);
            }
            return Err(err).context("Failed to move validated plugin into installed directory.");
        }
        if backup_dir.exists() {
            let _ = std::fs::remove_dir_all(&backup_dir);
        }

        let canonical_target =
            std::fs::canonicalize(&target_dir).unwrap_or_else(|_| target_dir.clone());
        let now = now_ms();
        let mut state = self.load_state_sync()?;
        let prev_entry = state.plugins.get(&manifest.id);
        let prev_installed_at = prev_entry.and_then(|e| e.installed_at_ms);
        let next_status = match prev_entry.map(|e| e.status) {
            Some(PluginStatus::Disabled) => PluginStatus::Disabled,
            _ => PluginStatus::Enabled,
        };

        let declared = dedup_preserve_order(&manifest.permissions);
        let granted_permissions = match options.granted_permissions {
            Some(requested) => {
                let declared_set: HashSet<&str> = declared.iter().map(String::as_str).collect();
                let filtered: Vec<String> = requested
                    .into_iter()
                    .filter(|p| declared_set.contains(p.as_str()))
                    .collect();
                dedup_preserve_order(&filtered)
            }
            None => declared,
        };

        let entry = PluginStateEntry {
            id: manifest.id.clone(),
            source: PluginSource::Installed,
            trusted,
            status: next_status,
            root_path: canonical_target.to_string_lossy().into_owned(),
            granted_permissions,
            installed_at_ms: Some(prev_installed_at.unwrap_or(now)),
            updated_at_ms: Some(now),
        };
        state.plugins.insert(manifest.id.clone(), entry.clone());
        self.save_state_sync(&state)?;

        Ok(build_plugin_info_with_manifest(&entry, manifest))
    }

    pub async fn dev_mount(&self, dir_path: &Path) -> Result<InstalledPluginInfo> {
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;

        let canonical_dir = std::fs::canonicalize(dir_path).with_context(|| {
            format!("Dev plugin directory does not exist: {}", dir_path.display())
        })?;
        let manifest = load_and_validate_manifest(&canonical_dir)?;

        let now = now_ms();
        let mut state = self.load_state_sync()?;
        let entry = PluginStateEntry {
            id: manifest.id.clone(),
            source: PluginSource::Dev,
            trusted: false,
            status: PluginStatus::Enabled,
            root_path: canonical_dir.to_string_lossy().into_owned(),
            granted_permissions: dedup_preserve_order(&manifest.permissions),
            installed_at_ms: Some(now),
            updated_at_ms: Some(now),
        };
        state.plugins.insert(manifest.id.clone(), entry.clone());
        self.save_state_sync(&state)?;

        Ok(build_plugin_info_with_manifest(&entry, manifest))
    }

    pub async fn dev_unmount(&self, plugin_id: &str) -> Result<()> {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        let mut state = self.load_state_sync()?;
        let Some(entry) = state.plugins.get(plugin_id) else {
            bail!("Plugin '{plugin_id}' is not mounted.");
        };
        if entry.source != PluginSource::Dev {
            bail!("Plugin '{plugin_id}' is not a dev-mounted plugin.");
        }
        state.plugins.remove(plugin_id);
        self.save_state_sync(&state)?;
        Ok(())
    }

    pub async fn enable_plugin(&self, plugin_id: &str) -> Result<InstalledPluginInfo> {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;
        let mut state = self.load_state_sync()?;
        let was_tracked = state.plugins.contains_key(plugin_id);
        let mut entry = self
            .effective_entries_sync(&state)
            .remove(plugin_id)
            .with_context(|| format!("Plugin '{plugin_id}' not found."))?;

        let manifest = load_and_validate_manifest(Path::new(&entry.root_path))?;
        if manifest.id != plugin_id {
            bail!(
                "Manifest id '{}' does not match plugin '{plugin_id}'.",
                manifest.id
            );
        }

        entry.status = PluginStatus::Enabled;
        entry.updated_at_ms = Some(now_ms());
        if !was_tracked && entry.granted_permissions.is_empty() {
            entry.granted_permissions = dedup_preserve_order(&manifest.permissions);
        }

        state.plugins.insert(plugin_id.to_owned(), entry.clone());
        self.save_state_sync(&state)?;

        Ok(build_plugin_info_with_manifest(&entry, manifest))
    }

    pub async fn disable_plugin(&self, plugin_id: &str) -> Result<InstalledPluginInfo> {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;
        let mut state = self.load_state_sync()?;
        let mut entry = self
            .effective_entries_sync(&state)
            .remove(plugin_id)
            .with_context(|| format!("Plugin '{plugin_id}' not found."))?;

        entry.status = PluginStatus::Disabled;
        entry.updated_at_ms = Some(now_ms());
        state.plugins.insert(plugin_id.to_owned(), entry.clone());
        self.save_state_sync(&state)?;

        Ok(build_plugin_info(&entry))
    }

    pub async fn uninstall_plugin(&self, plugin_id: &str) -> Result<()> {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;
        let mut state = self.load_state_sync()?;
        let mut entry = self
            .effective_entries_sync(&state)
            .remove(plugin_id)
            .with_context(|| format!("Plugin '{plugin_id}' not found."))?;

        entry.status = PluginStatus::Uninstalled;
        entry.updated_at_ms = Some(now_ms());
        state.plugins.insert(plugin_id.to_owned(), entry);
        self.save_state_sync(&state)?;
        Ok(())
    }

    pub async fn purge_plugin(&self, plugin_id: &str) -> Result<()> {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;
        let mut state = self.load_state_sync()?;
        let removed_entry = state.plugins.remove(plugin_id);

        let is_dev = removed_entry
            .as_ref()
            .is_some_and(|e| e.source == PluginSource::Dev);

        if !is_dev {
            let installed_path = self.installed_dir().join(plugin_id);
            if installed_path.exists() {
                std::fs::remove_dir_all(&installed_path).with_context(|| {
                    format!(
                        "Failed to remove installed plugin directory {}",
                        installed_path.display()
                    )
                })?;
            }
        }

        let data_path = self.plugin_data_dir(plugin_id);
        if data_path.exists() {
            std::fs::remove_dir_all(&data_path).with_context(|| {
                format!("Failed to remove plugin data directory {}", data_path.display())
            })?;
        }

        self.save_state_sync(&state)?;
        Ok(())
    }

    pub async fn get_settings(&self, plugin_id: &str) -> Result<Value> {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        let path = self.plugin_settings_path(plugin_id);
        match std::fs::read(&path) {
            Ok(bytes) => {
                let parsed: Value = serde_json::from_slice(&bytes)
                    .with_context(|| format!("Invalid JSON in {}", path.display()))?;
                if parsed.is_object() {
                    Ok(parsed)
                } else {
                    Ok(Value::Object(Map::new()))
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Value::Object(Map::new())),
            Err(err) => Err(err).with_context(|| format!("Failed to read {}", path.display())),
        }
    }

    pub async fn set_settings(&self, plugin_id: &str, patch: Value) -> Result<Value> {
        validate_plugin_id(plugin_id)?;
        let patch_obj = patch
            .as_object()
            .context("Settings patch must be a JSON object.")?;

        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;
        let state = self.load_state_sync()?;
        let entry = self
            .effective_entries_sync(&state)
            .remove(plugin_id)
            .with_context(|| format!("Plugin '{plugin_id}' not found."))?;
        if entry.status == PluginStatus::Uninstalled {
            bail!("Cannot modify settings for uninstalled plugin '{plugin_id}'.");
        }

        if let Ok(manifest) = load_and_validate_manifest(Path::new(&entry.root_path)) {
            validate_settings_patch(&manifest.contributes, patch_obj)?;
        }

        let path = self.plugin_settings_path(plugin_id);
        let mut current = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
                Ok(Value::Object(map)) => map,
                _ => Map::new(),
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Map::new(),
            Err(err) => return Err(err).with_context(|| format!("Failed to read {}", path.display())),
        };

        for (k, v) in patch_obj {
            current.insert(k.clone(), v.clone());
        }

        let full = Value::Object(current);
        let bytes = serde_json::to_vec_pretty(&full)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        atomic_write_sync(&path, &bytes)?;
        Ok(full)
    }

    pub async fn read_kv_map(&self, plugin_id: &str) -> Result<Map<String, Value>> {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        let path = self.plugin_kv_path(plugin_id);
        read_kv_map_sync(&path)
    }

    pub async fn mutate_kv_map<T, F>(&self, plugin_id: &str, f: F) -> Result<T>
    where
        F: FnOnce(&mut Map<String, Value>) -> Result<T>,
    {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        let path = self.plugin_kv_path(plugin_id);
        let mut map = read_kv_map_sync(&path)?;
        let result = f(&mut map)?;
        let bytes = serialize_kv_with_limit(&map)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        atomic_write_sync(&path, &bytes)?;
        Ok(result)
    }

    /// Updates granted permissions for a tracked or discovered plugin, strictly intersected with
    /// permissions declared in its `plugin.json`.
    pub async fn set_granted_permissions(
        &self,
        plugin_id: &str,
        granted: Vec<String>,
    ) -> Result<InstalledPluginInfo> {
        validate_plugin_id(plugin_id)?;
        let _guard = self.io_lock.lock().await;
        self.ensure_layout_sync()?;
        let mut state = self.load_state_sync()?;
        let mut entry = self
            .effective_entries_sync(&state)
            .remove(plugin_id)
            .with_context(|| format!("Plugin '{plugin_id}' not found."))?;

        let manifest_opt = load_and_validate_manifest(Path::new(&entry.root_path)).ok();
        let next_granted = match &manifest_opt {
            Some(manifest) => {
                let declared: HashSet<&str> =
                    manifest.permissions.iter().map(String::as_str).collect();
                let filtered: Vec<String> = granted
                    .into_iter()
                    .filter(|p| declared.contains(p.as_str()))
                    .collect();
                dedup_preserve_order(&filtered)
            }
            None => {
                if granted.is_empty() {
                    Vec::new()
                } else {
                    bail!("Cannot grant permissions for plugin '{plugin_id}' with invalid manifest.");
                }
            }
        };

        entry.granted_permissions = next_granted;
        entry.updated_at_ms = Some(now_ms());
        state.plugins.insert(plugin_id.to_owned(), entry.clone());
        self.save_state_sync(&state)?;

        Ok(match manifest_opt {
            Some(manifest) => build_plugin_info_with_manifest(&entry, manifest),
            None => build_plugin_info(&entry),
        })
    }
}

fn read_kv_map_sync(path: &Path) -> Result<Map<String, Value>> {
    match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Object(map)) => Ok(map),
            Ok(_) => Ok(Map::new()),
            Err(err) => Err(err).with_context(|| format!("Invalid JSON in {}", path.display())),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(err) => Err(err).with_context(|| format!("Failed to read {}", path.display())),
    }
}

fn build_plugin_info(entry: &PluginStateEntry) -> InstalledPluginInfo {
    match load_and_validate_manifest(Path::new(&entry.root_path)) {
        Ok(manifest) => {
            if manifest.id != entry.id {
                build_error_plugin_info(
                    entry,
                    format!(
                        "Manifest id '{}' does not match registered plugin id '{}'.",
                        manifest.id, entry.id
                    ),
                )
            } else {
                build_plugin_info_with_manifest(entry, manifest)
            }
        }
        Err(err) => build_error_plugin_info(entry, format!("{err:#}")),
    }
}

fn build_plugin_info_with_manifest(
    entry: &PluginStateEntry,
    manifest: PluginManifest,
) -> InstalledPluginInfo {
    InstalledPluginInfo {
        id: manifest.id.clone(),
        name: manifest.name,
        version: manifest.version,
        api_version: manifest.api_version,
        min_host_version: manifest.min_host_version,
        description: manifest.description,
        category: manifest.category,
        source: entry.source,
        trusted: entry.trusted,
        status: entry.status,
        root_path: entry.root_path.clone(),
        base_url: plugin_base_url(&manifest.id),
        entry_frontend: manifest.entry.frontend,
        permissions: manifest.permissions,
        granted_permissions: entry.granted_permissions.clone(),
        contributes: manifest.contributes,
        manifest_error: None,
    }
}

fn build_error_plugin_info(entry: &PluginStateEntry, error: String) -> InstalledPluginInfo {
    InstalledPluginInfo {
        id: entry.id.clone(),
        name: entry.id.clone(),
        version: "0.0.0".to_owned(),
        api_version: 0,
        min_host_version: None,
        description: None,
        category: None,
        source: entry.source,
        trusted: entry.trusted,
        status: entry.status,
        root_path: entry.root_path.clone(),
        base_url: plugin_base_url(&entry.id),
        entry_frontend: String::new(),
        permissions: Vec::new(),
        granted_permissions: entry.granted_permissions.clone(),
        contributes: Value::Object(Map::new()),
        manifest_error: Some(error),
    }
}

fn atomic_write_sync(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .context("Target path has no parent directory.")?;
    std::fs::create_dir_all(parent)?;
    let tmp_name = format!(
        ".{}.tmp.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        Uuid::new_v4()
    );
    let tmp_path = parent.join(tmp_name);
    std::fs::write(&tmp_path, bytes)
        .with_context(|| format!("Failed to write temp file {}", tmp_path.display()))?;
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err).with_context(|| format!("Failed to replace {}", path.display()));
    }
    Ok(())
}

fn unpack_zip_safely(archive_path: &Path, dest_dir: &Path) -> Result<()> {
    let file = File::open(archive_path)
        .with_context(|| format!("Failed to open package {}", archive_path.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .with_context(|| format!("Invalid zip archive {}", archive_path.display()))?;

    if archive.len() > MAX_ARCHIVE_FILES {
        bail!(
            "Package archive contains {} entries (max {MAX_ARCHIVE_FILES}).",
            archive.len()
        );
    }

    let mut total_unpacked: u64 = 0;

    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx)?;
        let raw_name = entry
            .name()
            .context("Package archive contains entry with invalid UTF-8 name.")?
            .into_owned();
        if entry.is_symlink() {
            bail!("Package archive contains disallowed symlink '{raw_name}'.");
        }

        if raw_name.contains('\\') || raw_name.contains('\0') {
            bail!("Package archive entry '{raw_name}' contains illegal path characters.");
        }
        let Some(enclosed) = entry.enclosed_name() else {
            bail!("Package archive entry '{raw_name}' attempts path traversal.");
        };

        let mut clean_rel = PathBuf::new();
        for comp in enclosed.components() {
            match comp {
                Component::Normal(seg) => clean_rel.push(seg),
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    bail!("Package archive entry '{raw_name}' attempts path traversal.");
                }
            }
        }
        if clean_rel.as_os_str().is_empty() {
            continue;
        }

        // Ignore macOS archive metadata folder if present.
        if clean_rel
            .components()
            .next()
            .is_some_and(|c| c == Component::Normal(std::ffi::OsStr::new("__MACOSX")))
        {
            continue;
        }

        let out_path = dest_dir.join(&clean_rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)?;
            continue;
        }

        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let remaining = MAX_ARCHIVE_UNPACKED_BYTES.saturating_sub(total_unpacked);
        let mut buf = Vec::new();
        let bytes_read = entry
            .by_ref()
            .take(remaining.saturating_add(1))
            .read_to_end(&mut buf)?;
        total_unpacked = total_unpacked.saturating_add(bytes_read as u64);
        if total_unpacked > MAX_ARCHIVE_UNPACKED_BYTES {
            bail!(
                "Package archive exceeds maximum unpacked size of {} bytes.",
                MAX_ARCHIVE_UNPACKED_BYTES
            );
        }

        std::fs::write(&out_path, &buf)?;
    }

    Ok(())
}

fn locate_package_root(stage_dir: &Path) -> Result<PathBuf> {
    if stage_dir.join("plugin.json").is_file() {
        return Ok(stage_dir.to_path_buf());
    }

    let mut subdirs = Vec::new();
    for item in std::fs::read_dir(stage_dir)? {
        let entry = item?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "__MACOSX" || name_str == ".DS_Store" {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            subdirs.push(path);
        }
    }

    if subdirs.len() == 1 && subdirs[0].join("plugin.json").is_file() {
        return Ok(subdirs.remove(0));
    }

    bail!("Package archive must contain plugin.json at the archive root (or single top-level directory).");
}

fn move_dir_with_fallback(src: &Path, dst: &Path) -> Result<()> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if std::fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    copy_dir_recursive(src, dst)?;
    std::fs::remove_dir_all(src)?;
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
}
