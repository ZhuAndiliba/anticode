use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Component, Path, PathBuf};

pub const SUPPORTED_PLUGIN_API_VERSION: u32 = 4;
pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const SUPPORTED_PLUGIN_SLOTS: &[&str] = &[
    "wallpaper",
    "sidebar.section",
    "composer.status",
    "settings.panel",
    "browser.panel",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginEntry {
    pub frontend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub api_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub entry: PluginEntry,
    #[serde(default)]
    pub min_host_version: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default = "default_contributes")]
    pub contributes: Value,
    #[serde(default)]
    pub trust: Value,
}

fn default_contributes() -> Value {
    Value::Object(Map::new())
}

/// Validates plugin ID against `^[a-z0-9][a-z0-9._-]{2,63}$` and forbids traversal tokens.
pub fn validate_plugin_id(id: &str) -> Result<()> {
    let bytes = id.as_bytes();
    if !(3..=64).contains(&bytes.len()) {
        bail!("Invalid plugin id '{id}': length must be between 3 and 64 characters.");
    }
    if id.contains("..") || id.contains('/') || id.contains('\\') {
        bail!("Invalid plugin id '{id}': path traversal characters are forbidden.");
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        bail!("Invalid plugin id '{id}': must start with a lowercase letter or digit.");
    }
    for &b in &bytes[1..] {
        if !(b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')) {
            bail!(
                "Invalid plugin id '{id}': only lowercase ASCII letters, digits, '.', '_', and '-' are allowed."
            );
        }
    }
    Ok(())
}

/// Validates a relative path inside a plugin directory (no absolute paths, backslashes, NUL, or `..`).
pub fn validate_relative_plugin_path(rel: &str, field_name: &str) -> Result<PathBuf> {
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        bail!("Invalid {field_name}: path cannot be empty.");
    }
    if trimmed.contains('\0') || trimmed.contains('\\') || trimmed.starts_with('/') {
        bail!("Invalid {field_name} '{rel}': must be a clean relative POSIX path.");
    }
    let mut normalized = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => normalized.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                bail!("Invalid {field_name} '{rel}': path traversal is forbidden.");
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        bail!("Invalid {field_name} '{rel}': path resolves to empty.");
    }
    Ok(normalized)
}

pub fn validate_permission_name(perm: &str) -> Result<()> {
    let bytes = perm.as_bytes();
    if !(2..=64).contains(&bytes.len()) {
        bail!("Invalid permission '{perm}': length must be 2..=64.");
    }
    if !bytes[0].is_ascii_lowercase() {
        bail!("Invalid permission '{perm}': must start with a lowercase ASCII letter.");
    }
    for &b in &bytes[1..] {
        if !(b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')) {
            bail!("Invalid permission '{perm}': contains illegal characters.");
        }
    }
    Ok(())
}

fn parse_semver_triple(raw: &str) -> Option<(u64, u64, u64)> {
    let core = raw.trim().split(['-', '+']).next()?.trim();
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

pub fn validate_manifest(manifest: &PluginManifest) -> Result<()> {
    if manifest.api_version != SUPPORTED_PLUGIN_API_VERSION {
        bail!(
            "Unsupported plugin apiVersion {}: expected {SUPPORTED_PLUGIN_API_VERSION}.",
            manifest.api_version
        );
    }
    validate_plugin_id(&manifest.id)?;
    if manifest.name.trim().is_empty() {
        bail!("Manifest 'name' must be a non-empty string.");
    }
    if manifest.version.trim().is_empty() {
        bail!("Manifest 'version' must be a non-empty string.");
    }
    if let Some(min_host) = manifest.min_host_version.as_deref() {
        let min_trimmed = min_host.trim();
        if min_trimmed.is_empty() {
            bail!("Manifest 'minHostVersion' cannot be blank when specified.");
        }
        if let (Some(req), Some(cur)) = (
            parse_semver_triple(min_trimmed),
            parse_semver_triple(HOST_VERSION),
        ) && req > cur
        {
            bail!(
                "Plugin '{}' requires host version >= {min_trimmed}, but current host version is {HOST_VERSION}.",
                manifest.id
            );
        }
    }

    let entry_rel = validate_relative_plugin_path(&manifest.entry.frontend, "entry.frontend")?;
    let ext = entry_rel
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    if !matches!(ext.as_deref(), Some("mjs" | "js")) {
        bail!(
            "Invalid entry.frontend '{}': must point to a .mjs or .js ES module.",
            manifest.entry.frontend
        );
    }

    for perm in &manifest.permissions {
        validate_permission_name(perm)?;
    }

    if !manifest.contributes.is_object() {
        bail!("Manifest 'contributes' must be a JSON object.");
    }
    if let Some(slots_val) = manifest.contributes.get("slots") {
        let Some(slots) = slots_val.as_array() else {
            bail!("Manifest 'contributes.slots' must be an array of slot IDs.");
        };
        for item in slots {
            let Some(slot_id) = item.as_str() else {
                bail!("Manifest 'contributes.slots' entries must be strings.");
            };
            if !SUPPORTED_PLUGIN_SLOTS.contains(&slot_id) {
                bail!("Unsupported plugin slot '{slot_id}' declared in contributes.slots.");
            }
        }
    }
    Ok(())
}

/// Loads `plugin.json` from `plugin_dir`, validates schema & constraints, and verifies that
/// `entry.frontend` exists inside the canonicalized `plugin_dir`.
pub fn load_and_validate_manifest(plugin_dir: &Path) -> Result<PluginManifest> {
    let canonical_root = std::fs::canonicalize(plugin_dir)
        .with_context(|| format!("Plugin directory does not exist: {}", plugin_dir.display()))?;
    if !canonical_root.is_dir() {
        bail!("Plugin root is not a directory: {}", plugin_dir.display());
    }

    let manifest_path = canonical_root.join("plugin.json");
    let raw = std::fs::read_to_string(&manifest_path)
        .with_context(|| format!("Failed to read {}", manifest_path.display()))?;
    let manifest: PluginManifest = serde_json::from_str(&raw)
        .with_context(|| format!("Invalid JSON in {}", manifest_path.display()))?;
    validate_manifest(&manifest)?;

    let entry_rel = validate_relative_plugin_path(&manifest.entry.frontend, "entry.frontend")?;
    let entry_abs = canonical_root.join(&entry_rel);
    let canonical_entry = std::fs::canonicalize(&entry_abs).with_context(|| {
        format!(
            "Declared entry.frontend '{}' does not exist in plugin directory.",
            manifest.entry.frontend
        )
    })?;
    if !canonical_entry.starts_with(&canonical_root) {
        bail!(
            "Declared entry.frontend '{}' escapes plugin root directory.",
            manifest.entry.frontend
        );
    }
    if !canonical_entry.is_file() {
        bail!(
            "Declared entry.frontend '{}' is not a regular file.",
            manifest.entry.frontend
        );
    }

    Ok(manifest)
}

/// Validates a settings patch against `contributes.settingsSchema.properties` (if present).
pub fn validate_settings_patch(contributes: &Value, patch: &Map<String, Value>) -> Result<()> {
    let Some(schema) = contributes.get("settingsSchema").and_then(Value::as_object) else {
        return Ok(());
    };
    let properties = schema.get("properties").and_then(Value::as_object);
    let forbid_additional = schema
        .get("additionalProperties")
        .and_then(Value::as_bool)
        == Some(false);

    for (key, value) in patch {
        let Some(prop_schema) = properties.and_then(|props| props.get(key)).and_then(Value::as_object)
        else {
            if forbid_additional {
                bail!("Setting '{key}' is not declared in settingsSchema.properties.");
            }
            continue;
        };

        if let Some(type_val) = prop_schema.get("type") {
            let matches_type = match type_val {
                Value::String(t) => value_matches_json_type(value, t),
                Value::Array(arr) => arr
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|t| value_matches_json_type(value, t)),
                _ => true,
            };
            if !matches_type {
                bail!("Setting '{key}' does not match expected schema type {type_val}.");
            }
        }

        if let Some(enum_vals) = prop_schema.get("enum").and_then(Value::as_array)
            && !enum_vals.iter().any(|allowed| allowed == value)
        {
            bail!("Setting '{key}' value is not in allowed enum set.");
        }

        if let Some(num) = value.as_f64() {
            if let Some(min) = prop_schema.get("minimum").and_then(Value::as_f64)
                && num < min
            {
                bail!("Setting '{key}' value {num} is less than minimum {min}.");
            }
            if let Some(max) = prop_schema.get("maximum").and_then(Value::as_f64)
                && num > max
            {
                bail!("Setting '{key}' value {num} is greater than maximum {max}.");
            }
        }
    }
    Ok(())
}

fn value_matches_json_type(value: &Value, schema_type: &str) -> bool {
    match schema_type {
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "number" => value.is_number(),
        "integer" => value.is_i64() || value.is_u64(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        "null" => value.is_null(),
        _ => true,
    }
}
