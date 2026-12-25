use super::{
    manifest::validate_plugin_id,
    store::{PluginHost, PluginStatus},
};
use std::path::{Component, Path, PathBuf};

/// Platform-matched base URL for a plugin, mirroring `agpreview` conventions.
pub fn plugin_base_url(plugin_id: &str) -> String {
    #[cfg(windows)]
    {
        format!("http://agplugin.localhost/{plugin_id}/")
    }
    #[cfg(not(windows))]
    {
        format!("agplugin://localhost/{plugin_id}/")
    }
}

/// Strict MIME allowlist for plugin static & ESM assets.
pub fn allowed_asset_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "mjs" | "js" => Some("text/javascript; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "json" => Some("application/json; charset=utf-8"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "gif" => Some("image/gif"),
        "woff2" => Some("font/woff2"),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

impl AssetResponse {
    fn text(status: u16, msg: &str) -> Self {
        Self {
            status,
            content_type: "text/plain; charset=utf-8",
            body: msg.as_bytes().to_vec(),
        }
    }
}

/// Percent-decodes a URI path segment/string strictly, returning `None` on invalid UTF-8 or NUL.
fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            let decoded = ((hi << 4) | lo) as u8;
            if decoded == 0 {
                return None;
            }
            out.push(decoded);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return None;
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Strips a single optional virtual reload-generation path segment (`@g<digits>/...`).
/// This keeps relative ESM child imports scoped to the current plugin generation in browser
/// module maps while still mapping safely onto the plugin root directory on disk.
fn strip_generation_prefix(rel: &str) -> &str {
    if let Some(rest) = rel.strip_prefix("@g")
        && let Some((digits, tail)) = rest.split_once('/')
        && !digits.is_empty()
        && digits.bytes().all(|b| b.is_ascii_digit())
    {
        return tail;
    }
    rel
}

/// Parses `(plugin_id, relative_asset_path)` from an `agplugin` URI host and path.
/// Supports:
/// - `agplugin://localhost/<id>/<rel_path>`
/// - `agplugin://localhost/<id>/@g<generation>/<rel_path>`
/// - `http://agplugin.localhost/<id>/<rel_path>`
/// - `http://agplugin.localhost/<id>/@g<generation>/<rel_path>`
/// - `agplugin://<id>/<rel_path>`
pub fn parse_agplugin_target(uri_host: Option<&str>, uri_path: &str) -> Option<(String, String)> {
    let clean_path = uri_path.split(['?', '#']).next().unwrap_or(uri_path);
    let trimmed = clean_path.trim_start_matches('/');

    let host_is_generic = matches!(
        uri_host.map(|h| h.to_ascii_lowercase()).as_deref(),
        None | Some("") | Some("localhost") | Some("agplugin.localhost")
    );

    if host_is_generic {
        let (plugin_id, rel) = trimmed.split_once('/')?;
        Some((plugin_id.to_owned(), strip_generation_prefix(rel).to_owned()))
    } else {
        let host = uri_host?;
        if trimmed.is_empty() {
            return None;
        }
        Some((host.to_owned(), strip_generation_prefix(trimmed).to_owned()))
    }
}

/// Resolves and reads a plugin asset with strict status, traversal, symlink, and MIME checks.
pub async fn resolve_plugin_asset(
    host: &PluginHost,
    uri_host: Option<&str>,
    uri_path: &str,
) -> AssetResponse {
    let Some((raw_id, raw_rel)) = parse_agplugin_target(uri_host, uri_path) else {
        return AssetResponse::text(404, "Missing plugin asset path");
    };

    let Some(plugin_id) = percent_decode_utf8(&raw_id) else {
        return AssetResponse::text(403, "Invalid plugin identifier encoding");
    };
    if validate_plugin_id(&plugin_id).is_err() {
        return AssetResponse::text(403, "Invalid plugin identifier");
    }

    let Some(entry) = host.get_state_entry(&plugin_id).await else {
        return AssetResponse::text(404, "Plugin not found");
    };
    if entry.status != PluginStatus::Enabled {
        return AssetResponse::text(403, "Plugin is not enabled");
    }

    let Some(decoded_rel) = percent_decode_utf8(&raw_rel) else {
        return AssetResponse::text(403, "Invalid asset path encoding");
    };
    if decoded_rel.is_empty()
        || decoded_rel.starts_with('/')
        || decoded_rel.contains('\\')
        || decoded_rel.contains('\0')
    {
        return AssetResponse::text(403, "Forbidden asset path");
    }

    let mut clean_rel = PathBuf::new();
    for comp in Path::new(&decoded_rel).components() {
        match comp {
            Component::Normal(seg) => clean_rel.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return AssetResponse::text(403, "Path traversal rejected");
            }
        }
    }
    if clean_rel.as_os_str().is_empty() {
        return AssetResponse::text(403, "Forbidden empty asset path");
    }

    let Some(mime) = allowed_asset_mime(&clean_rel) else {
        return AssetResponse::text(403, "Disallowed asset MIME type");
    };

    let Ok(canonical_root) = std::fs::canonicalize(&entry.root_path) else {
        return AssetResponse::text(404, "Plugin directory unavailable");
    };
    let candidate = canonical_root.join(&clean_rel);
    let canonical_target = match std::fs::canonicalize(&candidate) {
        Ok(path) => path,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return AssetResponse::text(404, "Plugin asset not found");
        }
        Err(_) => return AssetResponse::text(403, "Plugin asset inaccessible"),
    };

    if !canonical_target.starts_with(&canonical_root) {
        return AssetResponse::text(403, "Asset escapes plugin root");
    }
    if !canonical_target.is_file() {
        return AssetResponse::text(403, "Asset is not a regular file");
    }

    match tokio::fs::read(&canonical_target).await {
        Ok(bytes) => AssetResponse {
            status: 200,
            content_type: mime,
            body: bytes,
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            AssetResponse::text(404, "Plugin asset not found")
        }
        Err(_) => AssetResponse::text(500, "Failed to read plugin asset"),
    }
}

/// Converts an `AssetResponse` into a Tauri HTTP response with strict CORS & security headers.
pub fn to_tauri_http_response(asset: AssetResponse) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(asset.status)
        .header("Content-Type", asset.content_type)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*")
        .body(asset.body)
        .unwrap()
}
