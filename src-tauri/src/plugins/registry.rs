use super::{
    manifest::{HOST_VERSION, SUPPORTED_PLUGIN_API_VERSION, validate_plugin_id},
    store::{InstallOptions, InstalledPluginInfo, PluginHost},
};
use crate::updater::{SemVer, parse_semver};
use anyhow::{Context, Result, bail};
use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};
use url::Url;
use uuid::Uuid;

pub const DEFAULT_PLUGIN_REGISTRY_URL: &str =
    "https://zhuandiliba.github.io/anticode/plugins/registry.json";
pub const FALLBACK_PLUGIN_REGISTRY_URL: &str =
    "https://github.com/ZhuAndiliba/anticode/releases/download/plugins-archive/registry.json";

/// Trusted AntiCode official plugin signing public keys (minisign format, matching `tauri.conf.json`).
pub const OFFICIAL_PLUGIN_PUBKEYS: &[&str] = &[
    "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEQxNkEzNkExNzBDMDFCNjcKUldSbkc4QndvVFpxMFF1bDZIMzQ4cnJ4akZGYzN4NEF0NEpzdGRmZ2t3N1BLc21FR2hnRXNmUDgK",
];

pub const REGISTRY_SCHEMA_VERSION: u32 = 1;
pub const MAX_REGISTRY_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_PLUGIN_DOWNLOAD_BYTES: usize = 50 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RegistryReleaseEntry {
    pub version: String,
    pub api_version: u32,
    #[serde(default)]
    pub min_host_version: Option<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    pub asset_name: String,
    pub url: String,
    pub sha256: String,
    pub size: u64,
    #[serde(default)]
    pub signature: Option<String>,
    pub published_at: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RegistryPluginEntry {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub publisher: Option<String>,
    pub api_version: u32,
    #[serde(default)]
    pub permissions: Vec<String>,
    pub latest: String,
    #[serde(default)]
    pub releases: Vec<RegistryReleaseEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginRegistryDocument {
    pub schema_version: u32,
    pub updated_at: String,
    #[serde(default)]
    pub plugins: Vec<RegistryPluginEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRegistryPlugin {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub category: Option<String>,
    pub publisher: Option<String>,
    pub api_version: u32,
    pub permissions: Vec<String>,
    pub latest: String,
    pub compatible_release: Option<RegistryReleaseEntry>,
    pub releases: Vec<RegistryReleaseEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginRegistryFetchResult {
    pub registry_url: String,
    pub fetched_from: String,
    pub from_cache: bool,
    pub stale_error: Option<String>,
    pub schema_version: u32,
    pub updated_at: String,
    pub host_version: String,
    pub plugins: Vec<ResolvedRegistryPlugin>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePluginInstallRequest {
    pub url: String,
    #[serde(default)]
    pub expected_id: Option<String>,
    #[serde(default)]
    pub expected_version: Option<String>,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub signature: Option<String>,
    #[serde(default)]
    pub require_trusted: bool,
    #[serde(default)]
    pub granted_permissions: Option<Vec<String>>,
}

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.0.exists() {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

/// Validates that a remote registry or plugin package URL is a clean `https://` URL without credentials.
pub fn validate_remote_https_url(raw: &str, label: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("{label} URL 不能为空。");
    }
    let parsed = Url::parse(trimmed).with_context(|| format!("{label} URL 格式无效：{trimmed}"))?;
    if parsed.scheme() != "https" {
        bail!("{label} 仅允许使用 https:// 地址。");
    }
    if parsed.host_str().is_none() {
        bail!("{label} URL 缺少主机名。");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        bail!("{label} URL 不允许包含嵌入凭据。");
    }
    Ok(parsed.to_string())
}

pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Decodes a minisign public key from either:
/// - Tauri base64-wrapped minisign key box (`dW50cnVzdGVk...`)
/// - Raw 2-line minisign pubkey box (`untrusted comment: ...\nRW...`)
/// - Raw single-line base64 minisign public key (`RW...`)
pub fn decode_minisign_pubkey(raw: &str) -> Result<PublicKey> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("Minisign 公钥为空。");
    }
    if trimmed.contains('\n') {
        return PublicKey::decode(trimmed).map_err(|e| anyhow::anyhow!("无法解析 minisign 公钥：{e}"));
    }
    if let Ok(pk) = PublicKey::from_base64(trimmed) {
        return Ok(pk);
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed.as_bytes())
        .context("无法对 minisign 公钥执行 Base64 解码。")?;
    let text = String::from_utf8(decoded).context("Base64 解码后的 minisign 公钥不是合法 UTF-8。")?;
    PublicKey::decode(text.trim()).map_err(|e| anyhow::anyhow!("无法解析 minisign 公钥盒：{e}"))
}

/// Decodes a minisign signature from either:
/// - Tauri base64-wrapped `.sig` text (`dW50cnVzdGVk...`)
/// - Raw 4-line minisign signature text
pub fn decode_minisign_signature(raw: &str) -> Result<Signature> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("插件签名为空。");
    }
    if trimmed.contains('\n') {
        return Signature::decode(trimmed)
            .map_err(|e| anyhow::anyhow!("无法解析 minisign 签名：{e}"));
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed.as_bytes())
        .context("无法对插件签名执行 Base64 解码。")?;
    let text = String::from_utf8(decoded).context("Base64 解码后的插件签名不是合法 UTF-8。")?;
    Signature::decode(text.trim()).map_err(|e| anyhow::anyhow!("无法解析 minisign 签名盒：{e}"))
}

/// Verifies `archive_bytes` against `signature_raw` using any key in `trusted_pubkeys`.
pub fn verify_archive_signature(
    archive_bytes: &[u8],
    signature_raw: &str,
    trusted_pubkeys: &[&str],
) -> Result<()> {
    let sig = decode_minisign_signature(signature_raw)?;
    let mut parsed_any_key = false;
    for key_raw in trusted_pubkeys {
        if let Ok(pk) = decode_minisign_pubkey(key_raw) {
            parsed_any_key = true;
            if pk.verify(archive_bytes, &sig, false).is_ok() {
                return Ok(());
            }
        }
    }
    if !parsed_any_key {
        bail!("宿主未配置有效的官方签名公钥。");
    }
    bail!("插件签名校验失败：该包未通过官方公钥验证，可能已被篡改或来源不匹配。");
}

/// Checks for an adjacent `<package_path>.sig` file for local `.agplugin` packages.
/// - If absent: returns `Ok(false)` (unsigned local package).
/// - If present and valid against `trusted_pubkeys`: returns `Ok(true)`.
/// - If present and invalid: returns `Err(...)` to block tampered packages.
pub fn verify_local_sibling_signature(
    package_path: &Path,
    trusted_pubkeys: &[&str],
) -> Result<bool> {
    let mut sig_os = package_path.as_os_str().to_os_string();
    sig_os.push(".sig");
    let sig_path = PathBuf::from(sig_os);
    if !sig_path.is_file() {
        return Ok(false);
    }
    let sig_raw = std::fs::read_to_string(&sig_path)
        .with_context(|| format!("读取插件签名文件失败：{}", sig_path.display()))?;
    let archive_bytes = std::fs::read(package_path)
        .with_context(|| format!("读取插件包失败：{}", package_path.display()))?;
    verify_archive_signature(&archive_bytes, &sig_raw, trusted_pubkeys)
        .with_context(|| format!("本地签名文件校验失败（{}）", sig_path.display()))?;
    Ok(true)
}

fn is_release_compatible_with_host(release: &RegistryReleaseEntry, host_ver: Option<&SemVer>) -> bool {
    if release.api_version != SUPPORTED_PLUGIN_API_VERSION {
        return false;
    }
    let Some(min_raw) = release.min_host_version.as_deref() else {
        return true;
    };
    let trimmed = min_raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    match (parse_semver(trimmed), host_ver) {
        (Some(req), Some(cur)) => cur >= &req,
        _ => true,
    }
}

/// Selects the highest compatible release for `host_version`, preferring stable releases over prereleases.
pub fn select_compatible_release(
    releases: &[RegistryReleaseEntry],
    host_version: &str,
) -> Option<RegistryReleaseEntry> {
    let host_sv = parse_semver(host_version);
    let mut compatible: Vec<(SemVer, &RegistryReleaseEntry)> = releases
        .iter()
        .filter(|rel| is_release_compatible_with_host(rel, host_sv.as_ref()))
        .filter_map(|rel| parse_semver(&rel.version).map(|sv| (sv, rel)))
        .collect();

    compatible.sort_by(|(a, _), (b, _)| b.cmp(a));

    if let Some((_, stable)) = compatible.iter().find(|(sv, _)| sv.pre.is_empty()) {
        return Some((*stable).clone());
    }
    compatible.first().map(|(_, rel)| (*rel).clone())
}

pub fn parse_and_validate_registry_json(bytes: &[u8]) -> Result<PluginRegistryDocument> {
    let doc: PluginRegistryDocument =
        serde_json::from_slice(bytes).context("插件索引 registry.json 不是合法的 JSON 格式。")?;
    if doc.schema_version != REGISTRY_SCHEMA_VERSION {
        bail!(
            "不支持的插件索引版本 schemaVersion={}（当前客户端仅支持 {}）。",
            doc.schema_version,
            REGISTRY_SCHEMA_VERSION
        );
    }

    let mut seen_ids = HashSet::new();
    for plugin in &doc.plugins {
        validate_plugin_id(&plugin.id)?;
        if !seen_ids.insert(plugin.id.clone()) {
            bail!("插件索引包含重复插件 ID：{}", plugin.id);
        }
        for rel in &plugin.releases {
            validate_remote_https_url(&rel.url, &format!("插件 {}@{}", plugin.id, rel.version))?;
            if rel.sha256.len() != 64 || !rel.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
                bail!(
                    "插件 {}@{} 的 SHA-256 摘要格式无效。",
                    plugin.id,
                    rel.version
                );
            }
        }
    }

    Ok(doc)
}

pub fn resolve_registry_for_host(
    doc: PluginRegistryDocument,
    registry_url: String,
    fetched_from: String,
    from_cache: bool,
    stale_error: Option<String>,
    host_version: &str,
) -> PluginRegistryFetchResult {
    let mut plugins: Vec<ResolvedRegistryPlugin> = doc
        .plugins
        .into_iter()
        .map(|entry| {
            let mut releases = entry.releases;
            releases.sort_by(|a, b| match (parse_semver(&a.version), parse_semver(&b.version)) {
                (Some(sa), Some(sb)) => sb.cmp(&sa),
                _ => Ordering::Equal,
            });
            let compatible_release = select_compatible_release(&releases, host_version);
            ResolvedRegistryPlugin {
                id: entry.id,
                name: entry.name,
                description: entry.description,
                category: entry.category,
                publisher: entry.publisher,
                api_version: entry.api_version,
                permissions: entry.permissions,
                latest: entry.latest,
                compatible_release,
                releases,
            }
        })
        .collect();
    plugins.sort_by(|a, b| a.id.cmp(&b.id));

    PluginRegistryFetchResult {
        registry_url,
        fetched_from,
        from_cache,
        stale_error,
        schema_version: doc.schema_version,
        updated_at: doc.updated_at,
        host_version: host_version.to_owned(),
        plugins,
    }
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(format!("AntiCode/{HOST_VERSION}"))
        .build()
        .context("初始化插件下载 HTTP 客户端失败。")
}

async fn download_bytes_with_limit(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> Result<Vec<u8>> {
    let mut resp = client
        .get(url)
        .send()
        .await
        .with_context(|| format!("请求失败：{url}"))?;

    if !resp.status().is_success() {
        bail!("服务器返回状态码 {}：{url}", resp.status());
    }

    if let Some(len) = resp.content_length()
        && len as usize > max_bytes
    {
        bail!("远端文件大小 ({len} 字节) 超出允许上限 ({max_bytes} 字节)。");
    }

    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .with_context(|| format!("读取响应流失败：{url}"))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            bail!("远端文件体积超出允许上限 ({max_bytes} 字节)，已中止下载。");
        }
        out.extend_from_slice(&chunk);
    }

    Ok(out)
}

/// Fetches the plugin registry (falling back to GitHub Releases when using the default URL,
/// and falling back to on-disk cache if offline).
pub async fn fetch_plugin_registry(
    host: &PluginHost,
    registry_url_override: Option<&str>,
) -> Result<PluginRegistryFetchResult> {
    let primary_raw = match registry_url_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => custom.to_owned(),
        None => host.get_registry_url().await?,
    };
    let primary_url = validate_remote_https_url(&primary_raw, "插件源")?;

    let mut candidates = vec![primary_url.clone()];
    if primary_url == DEFAULT_PLUGIN_REGISTRY_URL {
        candidates.push(FALLBACK_PLUGIN_REGISTRY_URL.to_owned());
    }

    let client = build_http_client(20)?;
    let mut errors = Vec::new();

    for candidate in &candidates {
        match download_bytes_with_limit(&client, candidate, MAX_REGISTRY_BYTES).await {
            Ok(bytes) => match parse_and_validate_registry_json(&bytes) {
                Ok(doc) => {
                    let _ = host.save_registry_cache(&primary_url, &bytes).await;
                    return Ok(resolve_registry_for_host(
                        doc,
                        primary_url,
                        candidate.clone(),
                        false,
                        None,
                        HOST_VERSION,
                    ));
                }
                Err(err) => {
                    errors.push(format!("{candidate}: {err:#}"));
                }
            },
            Err(err) => {
                errors.push(format!("{candidate}: {err:#}"));
            }
        }
    }

    let combined_err = errors.join("；");
    if let Some((cached_url, cached_bytes)) = host.load_registry_cache().await
        && cached_url == primary_url
        && let Ok(doc) = parse_and_validate_registry_json(&cached_bytes)
    {
        return Ok(resolve_registry_for_host(
            doc,
            primary_url,
            cached_url,
            true,
            Some(combined_err),
            HOST_VERSION,
        ));
    }

    bail!("无法拉取插件目录：{combined_err}");
}

/// Verifies archive bytes (SHA-256 + minisign signature) and installs into `PluginHost`.
/// Separated from HTTP download so tests can verify the full verification + install pipeline offline.
pub async fn verify_and_install_archive_bytes(
    host: &PluginHost,
    archive_bytes: &[u8],
    req: &RemotePluginInstallRequest,
    trusted_pubkeys: &[&str],
) -> Result<InstalledPluginInfo> {
    if archive_bytes.is_empty() {
        bail!("下载的插件包为空文件。");
    }
    if archive_bytes.len() > MAX_PLUGIN_DOWNLOAD_BYTES {
        bail!(
            "插件包大小 ({} 字节) 超出上限 ({MAX_PLUGIN_DOWNLOAD_BYTES} 字节)。",
            archive_bytes.len()
        );
    }

    if let Some(expected_sha) = req
        .expected_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let actual_sha = compute_sha256_hex(archive_bytes);
        if !actual_sha.eq_ignore_ascii_case(expected_sha) {
            bail!(
                "插件包 SHA-256 校验失败：期望 {expected_sha}，实际 {actual_sha}。文件可能已损坏或被篡改。"
            );
        }
    }

    let sig_trimmed = req
        .signature
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let trusted = match sig_trimmed {
        Some(sig) => {
            verify_archive_signature(archive_bytes, sig, trusted_pubkeys)?;
            true
        }
        None => {
            if req.require_trusted {
                bail!("该插件发布项缺少官方签名，已拒绝安装。");
            }
            false
        }
    };

    std::fs::create_dir_all(host.staging_dir())?;
    let tmp_pkg = host
        .staging_dir()
        .join(format!("download-{}.agplugin", Uuid::new_v4()));
    let _cleanup = TempFileGuard(tmp_pkg.clone());
    std::fs::write(&tmp_pkg, archive_bytes)
        .with_context(|| format!("写入临时插件包失败：{}", tmp_pkg.display()))?;

    host.install_package_with_options(
        &tmp_pkg,
        InstallOptions {
            trusted,
            expected_id: req.expected_id.clone(),
            expected_version: req.expected_version.clone(),
            granted_permissions: req.granted_permissions.clone(),
            check_sibling_signature: false,
        },
    )
    .await
}

/// Downloads a remote `.agplugin` package, verifies SHA-256 and minisign signature, and installs it atomically.
pub async fn download_and_install_plugin(
    host: &PluginHost,
    req: RemotePluginInstallRequest,
) -> Result<InstalledPluginInfo> {
    let url = validate_remote_https_url(&req.url, "插件包下载")?;
    let client = build_http_client(60)?;
    let bytes = download_bytes_with_limit(&client, &url, MAX_PLUGIN_DOWNLOAD_BYTES).await?;
    verify_and_install_archive_bytes(host, &bytes, &req, OFFICIAL_PLUGIN_PUBKEYS).await
}
