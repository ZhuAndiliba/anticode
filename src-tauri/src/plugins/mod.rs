pub mod capabilities;
pub mod manifest;
pub mod protocol;
pub mod registry;
pub mod store;

pub use capabilities::{
    BrowserObserveConsoleError, BrowserObserveSummary, BrowserObserveTab,
    CAPABILITY_BROWSER_OBSERVE, MAX_BROWSER_OBSERVE_CONSOLE_ERRORS, MAX_KV_FILE_BYTES,
    PermissionGuard, SanitizedHost, TelemetrySummary, handle_browser_observe,
    handle_storage_plugin, sanitize_browser_observe_summary, sanitize_hosts, sanitize_observe_url,
};
pub use manifest::{
    HOST_VERSION, PluginEntry, PluginManifest, SUPPORTED_PLUGIN_API_VERSION,
    SUPPORTED_PLUGIN_SLOTS, load_and_validate_manifest, validate_manifest, validate_plugin_id,
    validate_settings_patch,
};
pub use protocol::{
    AssetResponse, allowed_asset_mime, parse_agplugin_target, plugin_base_url,
    resolve_plugin_asset, to_tauri_http_response,
};
pub use registry::{
    DEFAULT_PLUGIN_REGISTRY_URL, FALLBACK_PLUGIN_REGISTRY_URL, OFFICIAL_PLUGIN_PUBKEYS,
    PluginRegistryDocument, PluginRegistryFetchResult, REGISTRY_SCHEMA_VERSION,
    RegistryPluginEntry, RegistryReleaseEntry, RemotePluginInstallRequest, ResolvedRegistryPlugin,
    compute_sha256_hex, decode_minisign_pubkey, decode_minisign_signature,
    download_and_install_plugin, fetch_plugin_registry, parse_and_validate_registry_json,
    resolve_registry_for_host, select_compatible_release, validate_remote_https_url,
    verify_and_install_archive_bytes, verify_archive_signature, verify_local_sibling_signature,
};
pub use store::{
    InstallOptions, InstalledPluginInfo, PackagePreview, PluginHost, PluginSource, PluginStatus,
};

#[cfg(test)]
mod tests;
