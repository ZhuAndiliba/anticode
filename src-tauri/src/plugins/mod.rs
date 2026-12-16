pub mod capabilities;
pub mod manifest;
pub mod protocol;
pub mod store;

pub use capabilities::{
    MAX_KV_FILE_BYTES, PermissionGuard, SanitizedHost, TelemetrySummary, handle_storage_plugin,
    sanitize_hosts,
};
pub use manifest::{
    HOST_VERSION, PluginEntry, PluginManifest, SUPPORTED_PLUGIN_API_VERSION,
    load_and_validate_manifest, validate_manifest, validate_plugin_id, validate_settings_patch,
};
pub use protocol::{
    AssetResponse, allowed_asset_mime, parse_agplugin_target, plugin_base_url,
    resolve_plugin_asset, to_tauri_http_response,
};
pub use store::{InstalledPluginInfo, PluginHost, PluginSource, PluginStatus};

#[cfg(test)]
mod tests;
