//! Chrome for Testing (CfT) runtime discovery, China-accelerated resumable
//! multi-source downloader, integrity verification, and safe atomic extraction.

use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    fmt::Write as _,
    fs::OpenOptions,
    io::{Read as _, Seek as _, SeekFrom, Write as _},
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    fs,
    sync::{Mutex, watch},
    task::JoinSet,
    time::timeout,
};
use url::Url;
use uuid::Uuid;

/// Default chunk size for 4-way concurrent Range downloads (8 MiB).
pub const DOWNLOAD_CHUNK_BYTES: u64 = 8 * 1024 * 1024;
/// Default worker count for concurrent Range downloads.
pub const DOWNLOAD_CONCURRENCY: usize = 4;
/// Minimum plausible Chrome for Testing archive size (50 MiB) to reject
/// captive portals / HTML SPA "fake 200" responses.
pub const MIN_CFT_ARCHIVE_BYTES: u64 = 50 * 1024 * 1024;
/// Probe timeout per mirror source during Happy Eyeballs racing.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// Slow-speed threshold (64 KiB/s) sustained for 15s triggers failover.
const SLOW_SPEED_THRESHOLD_BPS: u64 = 64 * 1024;
const SLOW_SPEED_WINDOW: Duration = Duration::from_secs(15);

/// Verified pinned Chrome for Testing package metadata.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PinnedCftPackage {
    pub platform: &'static str,
    pub size_bytes: u64,
    /// Official Google Cloud Storage MD5 digest (`x-goog-hash: md5=...`), hex lowercase.
    pub official_md5_hex: &'static str,
    /// Full SHA-256 hex digest computed by `scripts/sync-cft-manifest.mjs --compute-sha256`.
    /// Never populated with unverified placeholders.
    pub verified_sha256: Option<&'static str>,
}

// BEGIN_CFT_PINNED_MANIFEST (managed by scripts/sync-cft-manifest.mjs)
pub const PINNED_CFT_VERSION: &str = "159.0.8154.112";

pub const VERIFIED_CFT_PACKAGES: &[PinnedCftPackage] = &[
    PinnedCftPackage {
        platform: "mac-arm64",
        size_bytes: 201509367,
        official_md5_hex: "63d55f11cdebbaa5068d774411095bb3",
        verified_sha256: None,
    },
    PinnedCftPackage {
        platform: "mac-x64",
        size_bytes: 213195981,
        official_md5_hex: "6294e698a164bf61ee0a447ceea3b82a",
        verified_sha256: None,
    },
    PinnedCftPackage {
        platform: "win64",
        size_bytes: 218390088,
        official_md5_hex: "9fcd394d2e4147afc71af13152cd37a9",
        verified_sha256: None,
    },
    PinnedCftPackage {
        platform: "linux64",
        size_bytes: 209036698,
        official_md5_hex: "7048c2f8a68e3bf5c932645ac42e530e",
        verified_sha256: None,
    },
    PinnedCftPackage {
        platform: "linux-arm64",
        size_bytes: 207265436,
        official_md5_hex: "7b5be675ec76a6901311c04fc91a8a19",
        verified_sha256: None,
    },
];
// END_CFT_PINNED_MANIFEST

pub const MANIFEST_JSON_URLS: &[&str] = &[
    "https://cdn.jsdelivr.net/gh/GoogleChromeLabs/chrome-for-testing@main/data/last-known-good-versions-with-downloads.json",
    "https://fastly.jsdelivr.net/gh/GoogleChromeLabs/chrome-for-testing@main/data/last-known-good-versions-with-downloads.json",
    "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json",
];

pub const NPMMIRROR_INDEX_URL: &str = "https://registry.npmmirror.com/-/binary/chrome-for-testing/";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrowserMirrorMode {
    #[default]
    Auto,
    NpmMirror,
    Official,
    Custom,
}

impl BrowserMirrorMode {
    pub fn from_str_lossy(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "npmmirror" => Self::NpmMirror,
            "official" => Self::Official,
            "custom" => Self::Custom,
            _ => Self::Auto,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::NpmMirror => "npmmirror",
            Self::Official => "official",
            Self::Custom => "custom",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BrowserInstallStage {
    Probing,
    Downloading,
    Verifying,
    Extracting,
    Ready,
    Cancelled,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserInstallProgress {
    pub stage: BrowserInstallStage,
    pub version: String,
    pub platform: String,
    pub downloaded_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    pub speed_bytes_per_sec: u64,
    pub resumed_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_label: Option<String>,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BrowserRuntimeSource {
    Managed,
    Custom,
    Missing,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxDependencyReport {
    pub missing_libs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_hint: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRuntimeStatus {
    pub platform: String,
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<BrowserRuntimeSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_version: Option<String>,
    pub pinned_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_path_valid: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_executable_path: Option<String>,
    pub mirror_mode: BrowserMirrorMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_mirror_base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_proxy: Option<String>,
    pub installing: bool,
    pub size_bytes: u64,
    pub runtime_bytes: u64,
    pub profile_bytes: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_libs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linux_deps: Option<LinuxDependencyReport>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BrowserRuntimeOptions {
    pub custom_executable_path: Option<String>,
    pub mirror_mode: BrowserMirrorMode,
    pub custom_mirror_base: Option<String>,
    pub download_proxy: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadSource {
    pub label: String,
    pub url: String,
}

#[derive(Clone, Debug)]
struct ProbedSource {
    source: DownloadSource,
    resolved_url: String,
    total_bytes: u64,
    supports_range: bool,
    etag: Option<String>,
    latency_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadMeta {
    version: String,
    platform: String,
    total_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    etag: Option<String>,
    chunk_size: u64,
    completed_chunks: Vec<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CurrentRuntimePointer {
    version: String,
    platform: String,
    installed_at_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LatestManifestInfo {
    pub version: String,
    pub source: String,
}

#[derive(Clone, Debug)]
pub struct ExpectedIntegrity {
    pub size_bytes: Option<u64>,
    pub official_md5_hex: Option<String>,
    pub verified_sha256: Option<String>,
}

pub fn pinned_package(platform: &str) -> Option<&'static PinnedCftPackage> {
    VERIFIED_CFT_PACKAGES
        .iter()
        .find(|pkg| pkg.platform == platform)
}

pub fn cft_platform_for(os: &str, arch: &str) -> (String, bool, Option<String>) {
    let os_norm = os.trim().to_ascii_lowercase();
    let arch_norm = arch.trim().to_ascii_lowercase();
    match (os_norm.as_str(), arch_norm.as_str()) {
        ("macos" | "darwin", "aarch64" | "arm64") => ("mac-arm64".to_owned(), true, None),
        ("macos" | "darwin", "x86_64" | "amd64") => ("mac-x64".to_owned(), true, None),
        ("windows", "x86_64" | "amd64") => ("win64".to_owned(), true, None),
        ("linux", "x86_64" | "amd64") => ("linux64".to_owned(), true, None),
        ("linux", "aarch64" | "arm64") => ("linux-arm64".to_owned(), true, None),
        ("windows", "aarch64" | "arm64") => (
            "win-arm64".to_owned(),
            false,
            Some(
                "Google Chrome for Testing 暂未提供 Windows ARM64 官方预编译包，请在设置页配置本机 Chrome/Chromium 的「自定义内核路径」。"
                    .to_owned(),
            ),
        ),
        _ => {
            let label = format!("{os_norm}/{arch_norm}");
            (
                label.clone(),
                false,
                Some(format!(
                    "当前平台 ({label}) 暂不支持一键下载官方 Chrome for Testing，请在设置页配置「自定义内核路径」。"
                )),
            )
        }
    }
}

pub fn current_cft_platform() -> (String, bool, Option<String>) {
    cft_platform_for(std::env::consts::OS, std::env::consts::ARCH)
}

pub fn relative_binary_path(platform: &str) -> Result<&'static str> {
    match platform {
        "mac-arm64" => {
            Ok("chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing")
        }
        "mac-x64" => {
            Ok("chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing")
        }
        "win64" => Ok("chrome-win64/chrome.exe"),
        "linux64" => Ok("chrome-linux64/chrome"),
        "linux-arm64" => Ok("chrome-linux-arm64/chrome"),
        other => bail!("Unsupported Chrome for Testing platform '{other}'."),
    }
}

pub fn validate_cft_version(version: &str) -> Result<String> {
    let trimmed = version.trim();
    ensure!(
        !trimmed.is_empty()
            && trimmed.len() <= 48
            && !trimmed.starts_with('.')
            && !trimmed.contains("..")
            && trimmed
                .chars()
                .all(|c| c.is_ascii_digit() || c == '.'),
        "Invalid Chrome for Testing version '{version}'."
    );
    Ok(trimmed.to_owned())
}

pub fn sanitize_http_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    ensure!(!trimmed.is_empty(), "镜像前缀地址不能为空。");
    let parsed = Url::parse(trimmed).context("自定义镜像前缀不是合法 URL")?;
    ensure!(
        matches!(parsed.scheme(), "http" | "https"),
        "自定义镜像前缀仅支持 http:// 或 https:// 协议。"
    );
    ensure!(parsed.host_str().is_some(), "自定义镜像前缀缺少主机名。");
    Ok(trimmed.to_owned())
}

pub fn sanitize_proxy_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "代理地址不能为空。");
    let parsed = Url::parse(trimmed).context("自定义代理不是合法 URL")?;
    ensure!(
        matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h"),
        "代理协议仅支持 http://、https://、socks5:// 或 socks5h://。"
    );
    ensure!(parsed.host_str().is_some(), "代理地址缺少主机名。");
    Ok(trimmed.to_owned())
}

/// Builds verified download candidate URLs in priority order.
/// Unverified/broken mirrors (e.g. Huawei SPA portal, 404 cloud/edu mirrors) are never included.
pub fn build_download_candidates(
    version: &str,
    platform: &str,
    mode: BrowserMirrorMode,
    custom_mirror_base: Option<&str>,
) -> Result<Vec<DownloadSource>> {
    let version = validate_cft_version(version)?;
    let _ = relative_binary_path(platform)?;
    let suffix = format!("{version}/{platform}/chrome-{platform}.zip");

    let custom_source = match custom_mirror_base.map(str::trim).filter(|s| !s.is_empty()) {
        Some(base) => {
            let clean = sanitize_http_base_url(base)?;
            Some(DownloadSource {
                label: "自定义镜像".to_owned(),
                url: format!("{clean}/{suffix}"),
            })
        }
        None => None,
    };

    let npm_cdn = DownloadSource {
        label: "npmmirror CDN".to_owned(),
        url: format!("https://cdn.npmmirror.com/binaries/chrome-for-testing/{suffix}"),
    };
    let npm_registry = DownloadSource {
        label: "npmmirror 镜像".to_owned(),
        url: format!("https://registry.npmmirror.com/-/binary/chrome-for-testing/{suffix}"),
    };
    let google = DownloadSource {
        label: "Google 官方".to_owned(),
        url: format!("https://storage.googleapis.com/chrome-for-testing-public/{suffix}"),
    };

    let mut out = Vec::new();
    match mode {
        BrowserMirrorMode::Auto => {
            if let Some(custom) = custom_source {
                out.push(custom);
            }
            out.push(npm_cdn);
            out.push(npm_registry);
            out.push(google);
        }
        BrowserMirrorMode::NpmMirror => {
            out.push(npm_cdn);
            out.push(npm_registry);
        }
        BrowserMirrorMode::Official => {
            out.push(google);
        }
        BrowserMirrorMode::Custom => {
            let custom = custom_source.context("已选择自定义镜像模式，但尚未填写自定义镜像前缀。")?;
            out.push(custom);
        }
    }
    Ok(out)
}

fn build_download_http_client(proxy_url: Option<&str>) -> Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .user_agent("AntiCode-BrowserRuntime/1.0");
    if let Some(raw) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        let valid = sanitize_proxy_url(raw)?;
        builder = builder.proxy(reqwest::Proxy::all(&valid).context("配置自定义下载代理失败")?);
    }
    builder.build().context("创建下载 HTTP 客户端失败")
}

fn parse_content_range_total(header_val: &str) -> Option<u64> {
    let (_, total_str) = header_val.trim().rsplit_once('/')?;
    if total_str == "*" {
        return None;
    }
    total_str.trim().parse::<u64>().ok()
}

fn is_disallowed_html_content_type(content_type: Option<&str>) -> bool {
    let Some(raw) = content_type else {
        return false;
    };
    let mime = raw
        .split(';')
        .next()
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase();
    matches!(
        mime.as_str(),
        "text/html" | "text/plain" | "application/xhtml+xml" | "application/json"
    )
}

async fn probe_single_source(
    client: &reqwest::Client,
    source: DownloadSource,
    min_size_bytes: u64,
) -> Result<ProbedSource> {
    let started = Instant::now();
    let resp = timeout(
        PROBE_TIMEOUT,
        client
            .get(&source.url)
            .header(reqwest::header::RANGE, "bytes=0-0")
            .send(),
    )
    .await
    .map_err(|_| anyhow!("探活超时 ({})", source.label))?
    .with_context(|| format!("探活失败 ({})", source.label))?;

    let status = resp.status();
    if status != reqwest::StatusCode::PARTIAL_CONTENT && status != reqwest::StatusCode::OK {
        bail!("{} 返回 HTTP {}", source.label, status.as_u16());
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());
    if is_disallowed_html_content_type(content_type) {
        bail!(
            "{} 返回了非安装包内容类型 ({})，疑似劫持或门户页",
            source.label,
            content_type.unwrap_or("unknown")
        );
    }

    let supports_range = status == reqwest::StatusCode::PARTIAL_CONTENT
        || resp
            .headers()
            .get(reqwest::header::ACCEPT_RANGES)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("bytes"));

    let total_bytes = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_content_range_total)
        .or_else(|| {
            if status == reqwest::StatusCode::OK {
                resp.content_length()
            } else {
                None
            }
        })
        .ok_or_else(|| anyhow!("{} 未返回有效文件总长度", source.label))?;

    if total_bytes < min_size_bytes {
        bail!(
            "{} 文件体积异常（{} B < 最小阈值 {} B），已拦截",
            source.label,
            total_bytes,
            min_size_bytes
        );
    }

    let etag = resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_owned());
    let resolved_url = resp.url().to_string();
    let latency_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;

    Ok(ProbedSource {
        source,
        resolved_url,
        total_bytes,
        supports_range,
        etag,
        latency_ms,
    })
}

async fn race_probe_sources(
    client: &reqwest::Client,
    candidates: Vec<DownloadSource>,
    min_size_bytes: u64,
) -> Result<Vec<ProbedSource>> {
    let mut set = JoinSet::new();
    for (idx, src) in candidates.into_iter().enumerate() {
        let c = client.clone();
        set.spawn(async move {
            let res = probe_single_source(&c, src, min_size_bytes).await;
            (idx, res)
        });
    }

    let mut ready = Vec::new();
    let mut errors = Vec::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((idx, Ok(probed))) => ready.push((idx, probed)),
            Ok((_, Err(err))) => errors.push(err.to_string()),
            Err(err) => errors.push(err.to_string()),
        }
    }

    if ready.is_empty() {
        bail!(
            "所有下载源均不可用：{}",
            if errors.is_empty() {
                "无可用候选源".to_owned()
            } else {
                errors.join("；")
            }
        );
    }

    // Sort by fastest probe latency first (break ties by original priority index).
    ready.sort_by_key(|(idx, p)| (p.latency_ms, *idx));
    Ok(ready.into_iter().map(|(_, p)| p).collect())
}

fn calc_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&t| t > 0)?;
    Some(((downloaded as u128).saturating_mul(100) / (total as u128)).min(100) as u8)
}

fn format_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn chunk_bounds(chunk_idx: usize, chunk_size: u64, total_bytes: u64) -> (u64, u64) {
    let start = (chunk_idx as u64).saturating_mul(chunk_size);
    let end = start
        .saturating_add(chunk_size)
        .min(total_bytes)
        .saturating_sub(1);
    (start, end)
}

fn load_reusable_meta(
    meta_path: &Path,
    part_path: &Path,
    version: &str,
    platform: &str,
    total_bytes: u64,
    chunk_size: u64,
) -> Option<DownloadMeta> {
    let raw = std::fs::read(meta_path).ok()?;
    let meta: DownloadMeta = serde_json::from_slice(&raw).ok()?;
    let part_len = std::fs::metadata(part_path).ok()?.len();
    let expected_chunks = total_bytes.div_ceil(chunk_size) as usize;
    if meta.version == version
        && meta.platform == platform
        && meta.total_bytes == total_bytes
        && meta.chunk_size == chunk_size
        && meta.completed_chunks.len() == expected_chunks
        && part_len == total_bytes
    {
        Some(meta)
    } else {
        None
    }
}

fn save_meta_atomic_sync(meta_path: &Path, meta: &DownloadMeta) -> Result<()> {
    let tmp = meta_path.with_extension("meta.json.tmp");
    let bytes = serde_json::to_vec_pretty(meta)?;
    std::fs::write(&tmp, bytes)?;
    let _ = std::fs::remove_file(meta_path);
    std::fs::rename(&tmp, meta_path)?;
    Ok(())
}

struct ChunkDownloadPlan<'a> {
    version: &'a str,
    platform: &'a str,
    part_path: &'a Path,
    meta_path: &'a Path,
    chunk_size: u64,
    concurrency: usize,
}

async fn download_chunked_resumable(
    client: &reqwest::Client,
    sources: &[ProbedSource],
    plan: &ChunkDownloadPlan<'_>,
    cancel_rx: watch::Receiver<bool>,
    on_progress: Arc<dyn Fn(BrowserInstallProgress) + Send + Sync>,
) -> Result<()> {
    let version = plan.version;
    let platform = plan.platform;
    let part_path = plan.part_path;
    let meta_path = plan.meta_path;
    let chunk_size = plan.chunk_size;
    let concurrency = plan.concurrency;
    ensure!(!sources.is_empty(), "No probed sources available.");
    let total_bytes = sources[0].total_bytes;

    // Fallback to single-stream when primary source doesn't support Range or file is tiny.
    let use_range = sources.iter().any(|s| s.supports_range) && total_bytes > chunk_size;
    if !use_range {
        return download_single_stream(
            client,
            sources,
            version,
            platform,
            part_path,
            cancel_rx,
            on_progress,
        )
        .await;
    }

    let total_chunks = total_bytes.div_ceil(chunk_size) as usize;
    let existing = load_reusable_meta(meta_path, part_path, version, platform, total_bytes, chunk_size);
    let meta = match existing {
        Some(m) => m,
        None => {
            if let Some(parent) = part_path.parent() {
                fs::create_dir_all(parent).await?;
            }
            let part_clone = part_path.to_path_buf();
            tokio::task::spawn_blocking(move || -> Result<()> {
                let f = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&part_clone)?;
                f.set_len(total_bytes)?;
                Ok(())
            })
            .await
            .context("Preallocating .part file failed")??;
            let fresh = DownloadMeta {
                version: version.to_owned(),
                platform: platform.to_owned(),
                total_bytes,
                etag: sources[0].etag.clone(),
                chunk_size,
                completed_chunks: vec![false; total_chunks],
            };
            save_meta_atomic_sync(meta_path, &fresh)?;
            fresh
        }
    };

    let mut pending_queue = VecDeque::new();
    let mut resumed_bytes = 0u64;
    for (idx, &done) in meta.completed_chunks.iter().enumerate() {
        let (start, end) = chunk_bounds(idx, chunk_size, total_bytes);
        let len = end.saturating_sub(start).saturating_add(1);
        if done {
            resumed_bytes = resumed_bytes.saturating_add(len);
        } else {
            pending_queue.push_back(idx);
        }
    }

    let downloaded_atomic = Arc::new(AtomicU64::new(resumed_bytes));
    let session_bytes_atomic = Arc::new(AtomicU64::new(0));
    let session_started = Instant::now();
    let active_source_idx = Arc::new(AtomicUsize::new(0));
    let queue = Arc::new(StdMutex::new(pending_queue));
    let meta_state = Arc::new(StdMutex::new(meta));
    let file_writer = Arc::new(StdMutex::new(
        OpenOptions::new()
            .write(true)
            .open(part_path)
            .with_context(|| format!("Opening {}", part_path.display()))?,
    ));
    let last_emit = Arc::new(StdMutex::new(Instant::now() - Duration::from_secs(1)));
    let aborted = Arc::new(AtomicBool::new(false));
    let sources = Arc::new(sources.to_vec());
    let meta_path_arc = Arc::new(meta_path.to_path_buf());

    let emit_now = |force: bool| {
        let mut guard = last_emit.lock().unwrap_or_else(|e| e.into_inner());
        if !force && guard.elapsed() < Duration::from_millis(120) {
            return;
        }
        *guard = Instant::now();
        drop(guard);

        let dl = downloaded_atomic.load(Ordering::Relaxed).min(total_bytes);
        let elapsed_ms = session_started.elapsed().as_millis().max(1) as u64;
        let session_dl = session_bytes_atomic.load(Ordering::Relaxed);
        let speed = session_dl.saturating_mul(1000) / elapsed_ms;
        let idx = active_source_idx
            .load(Ordering::Relaxed)
            .min(sources.len().saturating_sub(1));
        let label = sources[idx].source.label.clone();
        on_progress(BrowserInstallProgress {
            stage: BrowserInstallStage::Downloading,
            version: version.to_owned(),
            platform: platform.to_owned(),
            downloaded_bytes: dl,
            total_bytes: Some(total_bytes),
            percent: calc_percent(dl, Some(total_bytes)),
            speed_bytes_per_sec: speed,
            resumed_bytes,
            source_label: Some(label.clone()),
            message: format!("正在通过 {label} 并发下载浏览器内核…"),
        });
    };

    emit_now(true);

    let worker_count = concurrency.max(1).min(total_chunks.max(1));
    let mut workers = JoinSet::new();
    for _ in 0..worker_count {
        let client = client.clone();
        let sources = Arc::clone(&sources);
        let active_source_idx = Arc::clone(&active_source_idx);
        let queue = Arc::clone(&queue);
        let meta_state = Arc::clone(&meta_state);
        let meta_path = Arc::clone(&meta_path_arc);
        let file_writer = Arc::clone(&file_writer);
        let downloaded_atomic = Arc::clone(&downloaded_atomic);
        let session_bytes_atomic = Arc::clone(&session_bytes_atomic);
        let last_emit = Arc::clone(&last_emit);
        let aborted = Arc::clone(&aborted);
        let cancel_rx = cancel_rx.clone();
        let on_progress = Arc::clone(&on_progress);
        let version = version.to_owned();
        let platform = platform.to_owned();

        workers.spawn(async move {
            let mut consecutive_failures = 0usize;
            loop {
                if *cancel_rx.borrow() || aborted.load(Ordering::Relaxed) {
                    return Ok(());
                }
                let next_chunk = {
                    let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
                    q.pop_front()
                };
                let Some(chunk_idx) = next_chunk else {
                    return Ok(());
                };

                let (start, end) = chunk_bounds(chunk_idx, chunk_size, total_bytes);
                let expected_len = end.saturating_sub(start).saturating_add(1);
                let mut cur_src_idx = active_source_idx
                    .load(Ordering::Relaxed)
                    .min(sources.len().saturating_sub(1));

                let mut attempt_ok = false;
                let mut last_err: Option<anyhow::Error> = None;

                for _retry in 0..(sources.len().saturating_mul(3).max(3)) {
                    if *cancel_rx.borrow() || aborted.load(Ordering::Relaxed) {
                        queue
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .push_front(chunk_idx);
                        return Ok(());
                    }

                    let src = &sources[cur_src_idx];
                    let range_hdr = format!("bytes={start}-{end}");
                    let mut chunk_written_delta = 0u64;

                    let fetch_res: Result<()> = async {
                        let mut resp = timeout(
                            Duration::from_secs(20),
                            client
                                .get(&src.resolved_url)
                                .header(reqwest::header::RANGE, range_hdr)
                                .send(),
                        )
                        .await
                        .map_err(|_| anyhow!("分片请求超时 ({})", src.source.label))?
                        .with_context(|| format!("分片请求失败 ({})", src.source.label))?;

                        if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
                            bail!(
                                "{} 分片响应状态码异常: HTTP {}",
                                src.source.label,
                                resp.status().as_u16()
                            );
                        }

                        let mut write_offset = start;
                        let mut slow_since: Option<Instant> = None;
                        let mut window_bytes = 0u64;
                        let mut window_start = Instant::now();

                        while let Some(buf) = timeout(Duration::from_secs(25), resp.chunk())
                            .await
                            .map_err(|_| anyhow!("读取分片数据超时 ({})", src.source.label))?
                            .context("读取分片流失败")?
                        {
                            if *cancel_rx.borrow() || aborted.load(Ordering::Relaxed) {
                                bail!("cancelled");
                            }
                            let n = buf.len() as u64;
                            let writer_clone = Arc::clone(&file_writer);
                            let offset_now = write_offset;
                            tokio::task::spawn_blocking(move || -> Result<()> {
                                let mut f = writer_clone
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                f.seek(SeekFrom::Start(offset_now))?;
                                f.write_all(&buf)?;
                                Ok(())
                            })
                            .await
                            .context("写入分片文件失败")??;

                            write_offset = write_offset.saturating_add(n);
                            chunk_written_delta = chunk_written_delta.saturating_add(n);
                            window_bytes = window_bytes.saturating_add(n);
                            let dl = downloaded_atomic
                                .fetch_add(n, Ordering::Relaxed)
                                .saturating_add(n);
                            let sess_dl = session_bytes_atomic
                                .fetch_add(n, Ordering::Relaxed)
                                .saturating_add(n);

                            // Slow-speed failover detection when backup sources exist.
                            if sources.len() > 1 && window_start.elapsed() >= Duration::from_secs(3)
                            {
                                let bps = window_bytes.saturating_mul(1000)
                                    / window_start.elapsed().as_millis().max(1) as u64;
                                if bps < SLOW_SPEED_THRESHOLD_BPS {
                                    let mark = *slow_since.get_or_insert_with(Instant::now);
                                    if mark.elapsed() >= SLOW_SPEED_WINDOW {
                                        bail!("{} 下载持续过慢 (<64 KB/s)，切换备用源", src.source.label);
                                    }
                                } else {
                                    slow_since = None;
                                }
                                window_bytes = 0;
                                window_start = Instant::now();
                            }

                            let should_emit = {
                                let mut g = last_emit.lock().unwrap_or_else(|e| e.into_inner());
                                if g.elapsed() >= Duration::from_millis(120) {
                                    *g = Instant::now();
                                    true
                                } else {
                                    false
                                }
                            };
                            if should_emit {
                                let elapsed_ms =
                                    session_started.elapsed().as_millis().max(1) as u64;
                                let speed = sess_dl.saturating_mul(1000) / elapsed_ms;
                                let label = src.source.label.clone();
                                on_progress(BrowserInstallProgress {
                                    stage: BrowserInstallStage::Downloading,
                                    version: version.clone(),
                                    platform: platform.clone(),
                                    downloaded_bytes: dl.min(total_bytes),
                                    total_bytes: Some(total_bytes),
                                    percent: calc_percent(dl.min(total_bytes), Some(total_bytes)),
                                    speed_bytes_per_sec: speed,
                                    resumed_bytes,
                                    source_label: Some(label.clone()),
                                    message: format!("正在通过 {label} 并发下载浏览器内核…"),
                                });
                            }
                        }

                        ensure!(
                            chunk_written_delta == expected_len,
                            "分片长度不匹配（预期 {expected_len} B，实际 {chunk_written_delta} B）"
                        );
                        Ok(())
                    }
                    .await;

                    match fetch_res {
                        Ok(()) => {
                            consecutive_failures = 0;
                            let mut meta_guard =
                                meta_state.lock().unwrap_or_else(|e| e.into_inner());
                            meta_guard.completed_chunks[chunk_idx] = true;
                            let _ = save_meta_atomic_sync(&meta_path, &meta_guard);
                            attempt_ok = true;
                            break;
                        }
                        Err(err) => {
                            // Roll back in-flight byte counters for this failed chunk retry.
                            if chunk_written_delta > 0 {
                                downloaded_atomic.fetch_sub(chunk_written_delta, Ordering::Relaxed);
                                session_bytes_atomic
                                    .fetch_sub(chunk_written_delta, Ordering::Relaxed);
                            }
                            if *cancel_rx.borrow() || aborted.load(Ordering::Relaxed) {
                                queue
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .push_front(chunk_idx);
                                return Ok(());
                            }
                            consecutive_failures += 1;
                            last_err = Some(err);
                            if sources.len() > 1
                                && (consecutive_failures >= 2
                                    || last_err
                                        .as_ref()
                                        .is_some_and(|e| e.to_string().contains("过慢")))
                            {
                                cur_src_idx = (cur_src_idx + 1) % sources.len();
                                active_source_idx.store(cur_src_idx, Ordering::Relaxed);
                                consecutive_failures = 0;
                            }
                            tokio::time::sleep(Duration::from_millis(350)).await;
                        }
                    }
                }

                if !attempt_ok {
                    aborted.store(true, Ordering::Relaxed);
                    return Err(last_err.unwrap_or_else(|| anyhow!("分片下载失败")));
                }
            }
        });
    }

    let mut first_err: Option<anyhow::Error> = None;
    while let Some(res) = workers.join_next().await {
        match res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
            Err(join_err) => {
                if first_err.is_none() {
                    first_err = Some(anyhow!("下载工作线程异常退出: {join_err}"));
                }
            }
        }
    }

    {
        let writer = file_writer.lock().unwrap_or_else(|e| e.into_inner());
        let _ = writer.sync_all();
    }

    if *cancel_rx.borrow() {
        bail!("BROWSER_INSTALL_CANCELLED");
    }
    if let Some(err) = first_err {
        return Err(err);
    }

    let all_done = meta_state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .completed_chunks
        .iter()
        .all(|&done| done);
    ensure!(all_done, "部分下载分片未完成，请重试。");
    emit_now(true);
    Ok(())
}

async fn download_single_stream(
    client: &reqwest::Client,
    sources: &[ProbedSource],
    version: &str,
    platform: &str,
    part_path: &Path,
    cancel_rx: watch::Receiver<bool>,
    on_progress: Arc<dyn Fn(BrowserInstallProgress) + Send + Sync>,
) -> Result<()> {
    let mut last_err: Option<anyhow::Error> = None;
    for src in sources {
        if *cancel_rx.borrow() {
            bail!("BROWSER_INSTALL_CANCELLED");
        }
        let started = Instant::now();
        let total = Some(src.total_bytes);
        let res: Result<()> = async {
            if let Some(parent) = part_path.parent() {
                fs::create_dir_all(parent).await?;
            }
            let mut resp = timeout(Duration::from_secs(20), client.get(&src.resolved_url).send())
                .await
                .map_err(|_| anyhow!("连接下载源超时 ({})", src.source.label))??
                .error_for_status()?;
            let mut file = fs::File::create(part_path).await?;
            let mut downloaded = 0u64;
            let mut last_emit = Instant::now() - Duration::from_secs(1);

            while let Some(chunk) = timeout(Duration::from_secs(25), resp.chunk())
                .await
                .map_err(|_| anyhow!("读取下载流超时 ({})", src.source.label))??
            {
                if *cancel_rx.borrow() {
                    bail!("BROWSER_INSTALL_CANCELLED");
                }
                tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await?;
                downloaded = downloaded.saturating_add(chunk.len() as u64);
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    last_emit = Instant::now();
                    let speed =
                        downloaded.saturating_mul(1000) / started.elapsed().as_millis().max(1) as u64;
                    on_progress(BrowserInstallProgress {
                        stage: BrowserInstallStage::Downloading,
                        version: version.to_owned(),
                        platform: platform.to_owned(),
                        downloaded_bytes: downloaded,
                        total_bytes: total,
                        percent: calc_percent(downloaded, total),
                        speed_bytes_per_sec: speed,
                        resumed_bytes: 0,
                        source_label: Some(src.source.label.clone()),
                        message: format!("正在通过 {} 下载浏览器内核…", src.source.label),
                    });
                }
            }
            tokio::io::AsyncWriteExt::flush(&mut file).await?;
            Ok(())
        }
        .await;

        match res {
            Ok(()) => return Ok(()),
            Err(err) if err.to_string().contains("BROWSER_INSTALL_CANCELLED") => return Err(err),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow!("所有下载源均失败")))
}

/// Computes `(size_bytes, sha256_hex, md5_hex)` in a single streaming pass.
pub async fn hash_archive_file(path: &Path) -> Result<(u64, String, String)> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<(u64, String, String)> {
        let mut f = std::fs::File::open(&path)
            .with_context(|| format!("Opening archive {} for hashing", path.display()))?;
        let mut sha = Sha256::new();
        let mut md5_ctx = md5::Context::new();
        let mut buf = vec![0u8; 64 * 1024];
        let mut total = 0u64;
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            sha.update(&buf[..n]);
            md5_ctx.consume(&buf[..n]);
            total = total.saturating_add(n as u64);
        }
        let sha_hex = format_hex(&sha.finalize());
        let md5_hex = format_hex(&md5_ctx.finalize().0);
        Ok((total, sha_hex, md5_hex))
    })
    .await
    .context("Archive hashing worker panicked")?
}

pub fn verify_archive_integrity(
    actual_size: u64,
    actual_sha256: &str,
    actual_md5: &str,
    expected: &ExpectedIntegrity,
) -> Result<()> {
    if let Some(exp_size) = expected.size_bytes {
        ensure!(
            actual_size == exp_size,
            "安装包体积校验失败（预期 {exp_size} B，实际 {actual_size} B）。"
        );
    }
    if let Some(exp_sha) = expected.verified_sha256.as_deref() {
        ensure!(
            actual_sha256.eq_ignore_ascii_case(exp_sha),
            "安装包 SHA-256 强校验失败（预期 {exp_sha}，实际 {actual_sha256}），已阻止安装。"
        );
    }
    if let Some(exp_md5) = expected.official_md5_hex.as_deref() {
        ensure!(
            actual_md5.eq_ignore_ascii_case(exp_md5),
            "安装包官方 MD5 校验失败（预期 {exp_md5}，实际 {actual_md5}），已阻止安装。"
        );
    }
    Ok(())
}

/// Validates that a relative symlink target created at `link_rel` stays strictly inside `root`.
pub fn validate_symlink_target_within_root(
    link_rel: &Path,
    target: &str,
) -> Result<PathBuf> {
    let target_trimmed = target.trim();
    ensure!(!target_trimmed.is_empty(), "Empty symlink target in archive.");
    let target_path = Path::new(target_trimmed);
    ensure!(
        !target_path.is_absolute(),
        "Absolute symlink target '{}' is not allowed in archive.",
        target_trimmed
    );

    let mut stack: Vec<String> = Vec::new();
    if let Some(parent) = link_rel.parent() {
        for comp in parent.components() {
            match comp {
                Component::Normal(s) => stack.push(s.to_string_lossy().into_owned()),
                Component::CurDir => {}
                _ => bail!("Invalid link path '{}' in archive.", link_rel.display()),
            }
        }
    }

    for comp in target_path.components() {
        match comp {
            Component::Normal(s) => stack.push(s.to_string_lossy().into_owned()),
            Component::CurDir => {}
            Component::ParentDir => {
                if stack.pop().is_none() {
                    bail!(
                        "Symlink '{}' -> '{}' escapes extraction root.",
                        link_rel.display(),
                        target_trimmed
                    );
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                bail!("Disallowed absolute symlink target '{target_trimmed}'.");
            }
        }
    }
    Ok(target_path.to_path_buf())
}

/// Validates executable magic bytes for the target Chrome for Testing platform.
pub fn validate_executable_magic(platform: &str, header: &[u8]) -> Result<()> {
    ensure!(
        header.len() >= 4,
        "Extracted browser binary is too small to be a valid executable."
    );
    match platform {
        "mac-arm64" | "mac-x64" => {
            let ok = matches!(
                &header[0..4],
                [0xfe, 0xed, 0xfa, 0xcf]
                    | [0xcf, 0xfa, 0xed, 0xfe]
                    | [0xca, 0xfe, 0xba, 0xbe]
                    | [0xbe, 0xba, 0xfe, 0xca]
                    | [0xfe, 0xed, 0xfa, 0xce]
                    | [0xce, 0xfa, 0xed, 0xfe]
            );
            ensure!(ok, "提取出的 macOS 浏览器二进制文件头不是有效的 Mach-O 格式。");
        }
        "win64" => {
            ensure!(
                &header[0..2] == b"MZ",
                "提取出的 Windows 浏览器二进制文件头不是有效的 PE 可执行格式。"
            );
        }
        "linux64" | "linux-arm64" => {
            ensure!(
                &header[0..4] == b"\x7fELF",
                "提取出的 Linux 浏览器二进制文件头不是有效的 ELF 可执行格式。"
            );
        }
        _ => {}
    }
    Ok(())
}

/// Safely extracts a Chrome for Testing `.zip` archive into `staging_dir` with:
/// - Zip Slip protection (`enclosed_name`)
/// - Symlink restoration with root-escape protection (critical for macOS `.app` Frameworks)
/// - Unix permission restoration (`unix_mode`, plus `0o755` on main executable)
/// - Main binary existence and executable header magic check
pub fn extract_cft_zip_safe(
    zip_path: &Path,
    staging_dir: &Path,
    platform: &str,
    mut on_entry: impl FnMut(usize, usize),
) -> Result<PathBuf> {
    let file = std::fs::File::open(zip_path)
        .with_context(|| format!("Opening archive {}", zip_path.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .with_context(|| format!("Parsing ZIP archive {}", zip_path.display()))?;

    std::fs::create_dir_all(staging_dir)?;
    let total_entries = archive.len();

    for idx in 0..total_entries {
        let mut entry = archive.by_index(idx)?;
        let rel = entry.enclosed_name().ok_or_else(|| {
            let raw = entry.name().map(|n| n.into_owned()).unwrap_or_default();
            anyhow!("Refusing unsafe archive entry path '{raw}' (Zip Slip).")
        })?;
        let dest = staging_dir.join(&rel);

        if entry.is_dir() {
            std::fs::create_dir_all(&dest)?;
        } else if entry.is_symlink() {
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut target_buf = Vec::new();
            entry
                .by_ref()
                .take(4096)
                .read_to_end(&mut target_buf)
                .context("Reading symlink target from ZIP entry")?;
            let target_str =
                String::from_utf8(target_buf).context("Symlink target is not valid UTF-8")?;
            let safe_target = validate_symlink_target_within_root(&rel, &target_str)?;
            if dest.symlink_metadata().is_ok() {
                let _ = std::fs::remove_file(&dest);
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&safe_target, &dest).with_context(|| {
                    format!(
                        "Creating symlink {} -> {}",
                        dest.display(),
                        safe_target.display()
                    )
                })?;
            }
            #[cfg(not(unix))]
            {
                // Symlinks are absent in win64 CfT zips; ignore safely if encountered.
                let _ = safe_target;
            }
        } else {
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut out = std::fs::File::create(&dest)
                .with_context(|| format!("Creating extracted file {}", dest.display()))?;
            std::io::copy(&mut entry, &mut out)
                .with_context(|| format!("Extracting {}", rel.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Some(mode) = entry.unix_mode() {
                    let perm_bits = mode & 0o777;
                    if perm_bits != 0 {
                        let _ = std::fs::set_permissions(
                            &dest,
                            std::fs::Permissions::from_mode(perm_bits),
                        );
                    }
                }
            }
        }
        on_entry(idx + 1, total_entries);
    }

    let rel_bin = relative_binary_path(platform)?;
    let bin_path = staging_dir.join(rel_bin);
    ensure!(
        bin_path.is_file(),
        "解压完成但未找到预期浏览器主程序：{}",
        bin_path.display()
    );

    let mut header = [0u8; 4];
    {
        let mut f = std::fs::File::open(&bin_path)?;
        let n = f.read(&mut header)?;
        validate_executable_magic(platform, &header[..n])?;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o755));
    }

    Ok(bin_path)
}

/// Parses `ldd` stdout lines to extract missing shared library names (`=> not found`).
pub fn parse_ldd_missing_libs(stdout: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some((lib_part, rest)) = trimmed.split_once("=>")
            && rest.trim().starts_with("not found")
        {
            let lib = lib_part.trim();
            if !lib.is_empty() && seen.insert(lib.to_owned()) {
                out.push(lib.to_owned());
            }
        }
    }
    out.sort();
    out
}

/// Generates actionable Debian/Ubuntu, Fedora/RHEL, and Arch install hints for missing Chromium libs.
pub fn build_linux_install_hint(missing_libs: &[String]) -> Option<String> {
    if missing_libs.is_empty() {
        return None;
    }
    Some(format!(
        "缺少系统共享库（{}）。可按发行版一键补齐：\n\
         • Debian/Ubuntu: sudo apt-get update && sudo apt-get install -y libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 || sudo apt-get install -y libasound2\n\
         • Fedora/RHEL: sudo dnf install -y nss nspr atk at-spi2-atk cups-libs libdrm libxkbcommon libXcomposite libXdamage libXfixes libXrandr mesa-libgbm alsa-lib\n\
         • Arch Linux: sudo pacman -S --needed nss nspr atk at-spi2-core cups libdrm libxkbcommon libxcomposite libxdamage libxfixes libxrandr mesa alsa-lib",
        missing_libs.join(", ")
    ))
}

#[cfg(target_os = "linux")]
pub async fn probe_linux_shared_libs(binary_path: &Path) -> Option<LinuxDependencyReport> {
    let out = timeout(
        Duration::from_secs(4),
        crate::ssh::hidden_command("ldd")
            .arg(binary_path)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let missing = parse_ldd_missing_libs(&stdout);
    if missing.is_empty() {
        None
    } else {
        let install_hint = build_linux_install_hint(&missing);
        Some(LinuxDependencyReport {
            missing_libs: missing,
            install_hint,
        })
    }
}

#[cfg(not(target_os = "linux"))]
pub async fn probe_linux_shared_libs(_binary_path: &Path) -> Option<LinuxDependencyReport> {
    None
}

async fn clear_macos_quarantine(_dir: &Path) {
    #[cfg(target_os = "macos")]
    {
        let _ = timeout(
            Duration::from_secs(8),
            crate::ssh::hidden_command("xattr")
                .args(["-dr", "com.apple.quarantine"])
                .arg(_dir)
                .kill_on_drop(true)
                .output(),
        )
        .await;
    }
}

async fn verify_macos_codesign_if_applicable(_runtime_dir: &Path, _platform: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let app_bundle = _runtime_dir
            .join(format!("chrome-{_platform}"))
            .join("Google Chrome for Testing.app");
        if !app_bundle.is_dir() {
            return Ok(());
        }
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(15),
            crate::ssh::hidden_command("codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(&app_bundle)
                .kill_on_drop(true)
                .output(),
        )
        .await
            && !out.status.success()
        {
            let stderr = String::from_utf8_lossy(&out.stderr);
            bail!("macOS 代码签名校验失败：{}", stderr.trim());
        }
    }
    Ok(())
}

/// Fetches the latest Stable Chrome for Testing version using China-friendly CDN fallbacks.
pub async fn fetch_latest_stable_manifest(proxy_url: Option<&str>) -> Result<LatestManifestInfo> {
    let client = build_download_http_client(proxy_url)?;
    let mut errors = Vec::new();
    for &url in MANIFEST_JSON_URLS {
        match timeout(Duration::from_secs(10), client.get(url).send()).await {
            Ok(Ok(resp)) if resp.status().is_success() => {
                if let Ok(val) = resp.json::<Value>().await
                    && let Some(ver) = val
                        .pointer("/channels/Stable/version")
                        .and_then(Value::as_str)
                    && let Ok(valid) = validate_cft_version(ver)
                {
                    return Ok(LatestManifestInfo {
                        version: valid,
                        source: url.to_owned(),
                    });
                }
            }
            Ok(Ok(resp)) => errors.push(format!("{url}: HTTP {}", resp.status().as_u16())),
            Ok(Err(e)) => errors.push(format!("{url}: {e}")),
            Err(_) => errors.push(format!("{url}: timeout")),
        }
    }

    // Pure domestic fallback: npmmirror directory JSON index.
    if let Ok(Ok(resp)) = timeout(Duration::from_secs(10), client.get(NPMMIRROR_INDEX_URL).send()).await
        && resp.status().is_success()
        && let Ok(entries) = resp.json::<Vec<Value>>().await
    {
        let mut versions: Vec<(Vec<u64>, String)> = entries
            .iter()
            .filter_map(|item| {
                let raw = item.get("name")?.as_str()?.trim_end_matches('/');
                let valid = validate_cft_version(raw).ok()?;
                let tuple: Option<Vec<u64>> =
                    valid.split('.').map(|p| p.parse::<u64>().ok()).collect();
                Some((tuple?, valid))
            })
            .collect();
        versions.sort_by(|a, b| b.0.cmp(&a.0));
        if let Some((_, latest)) = versions.into_iter().next() {
            return Ok(LatestManifestInfo {
                version: latest,
                source: NPMMIRROR_INDEX_URL.to_owned(),
            });
        }
    }

    bail!("获取最新 Chrome for Testing 清单失败：{}", errors.join("；"))
}

pub fn dir_size_bytes_sync(path: &Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            let Ok(m) = std::fs::symlink_metadata(&p) else {
                continue;
            };
            if m.is_file() {
                total = total.saturating_add(m.len());
            } else if m.is_dir() {
                stack.push(p);
            }
        }
    }
    total
}

/// Manages Chrome for Testing installation, verification, custom path resolution,
/// and disk accounting under `~/.antigravity-desktop/browser/`.
#[derive(Clone)]
pub struct BrowserRuntimeManager {
    base_dir_override: Option<PathBuf>,
    install_lock: Arc<Mutex<()>>,
    installing: Arc<AtomicBool>,
    cancel_tx: Arc<StdMutex<Option<watch::Sender<bool>>>>,
}

impl Default for BrowserRuntimeManager {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserRuntimeManager {
    pub fn new() -> Self {
        Self {
            base_dir_override: None,
            install_lock: Arc::new(Mutex::new(())),
            installing: Arc::new(AtomicBool::new(false)),
            cancel_tx: Arc::new(StdMutex::new(None)),
        }
    }

    pub fn with_base_dir(base_dir: PathBuf) -> Self {
        Self {
            base_dir_override: Some(base_dir),
            install_lock: Arc::new(Mutex::new(())),
            installing: Arc::new(AtomicBool::new(false)),
            cancel_tx: Arc::new(StdMutex::new(None)),
        }
    }

    pub fn browser_root(&self) -> Result<PathBuf> {
        if let Some(dir) = &self.base_dir_override {
            return Ok(dir.clone());
        }
        let home = std::env::home_dir().context("Could not resolve home directory")?;
        Ok(home.join(".antigravity-desktop").join("browser"))
    }

    pub fn downloads_dir(&self) -> Result<PathBuf> {
        Ok(self.browser_root()?.join("downloads"))
    }

    pub fn staging_dir(&self) -> Result<PathBuf> {
        Ok(self.browser_root()?.join("staging"))
    }

    pub fn runtimes_dir(&self) -> Result<PathBuf> {
        Ok(self.browser_root()?.join("runtimes"))
    }

    pub fn profiles_dir(&self) -> Result<PathBuf> {
        Ok(self.browser_root()?.join("profiles"))
    }

    pub fn default_profile_dir(&self) -> Result<PathBuf> {
        Ok(self.profiles_dir()?.join("default"))
    }

    fn current_pointer_path(&self) -> Result<PathBuf> {
        Ok(self.browser_root()?.join("current.json"))
    }

    pub fn is_installing(&self) -> bool {
        self.installing.load(Ordering::Relaxed)
    }

    /// Cancels an active download/installation while preserving `.part` + `.meta.json` for resume.
    pub fn cancel_install(&self) -> bool {
        let guard = self.cancel_tx.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(true);
            true
        } else {
            false
        }
    }

    fn read_current_pointer_sync(&self) -> Option<CurrentRuntimePointer> {
        let path = self.current_pointer_path().ok()?;
        let bytes = std::fs::read(path).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    async fn write_current_pointer(&self, ptr: &CurrentRuntimePointer) -> Result<()> {
        let path = self.current_pointer_path()?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).await?;
        }
        let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
        fs::write(&tmp, serde_json::to_vec_pretty(ptr)?).await?;
        #[cfg(windows)]
        if fs::try_exists(&path).await.unwrap_or(false) {
            let _ = fs::remove_file(&path).await;
        }
        fs::rename(&tmp, &path).await?;
        Ok(())
    }

    /// Resolves the active browser executable path (`Custom` takes precedence over `Managed`).
    pub fn resolve_executable(&self, custom_path: Option<&str>) -> Result<(BrowserRuntimeSource, Option<String>, Option<PathBuf>)> {
        if let Some(raw) = custom_path.map(str::trim).filter(|s| !s.is_empty()) {
            let candidate = PathBuf::from(raw);
            if candidate.is_file() {
                return Ok((BrowserRuntimeSource::Custom, None, Some(candidate)));
            }
            // macOS convenience: if user picked `.app` bundle directory, resolve inner binary.
            #[cfg(target_os = "macos")]
            if candidate.is_dir() && raw.ends_with(".app") {
                for name in [
                    "Google Chrome for Testing",
                    "Google Chrome",
                    "Chromium",
                    "Microsoft Edge",
                    "Brave Browser",
                ] {
                    let inner = candidate.join("Contents").join("MacOS").join(name);
                    if inner.is_file() {
                        return Ok((BrowserRuntimeSource::Custom, None, Some(inner)));
                    }
                }
            }
        }

        let (platform, supported, _) = current_cft_platform();
        if !supported {
            return Ok((BrowserRuntimeSource::Missing, None, None));
        }

        let rel_bin = relative_binary_path(&platform)?;
        if let Some(ptr) = self.read_current_pointer_sync()
            && ptr.platform == platform
        {
            let bin = self.runtimes_dir()?.join(&ptr.version).join(&platform).join(rel_bin);
            if bin.is_file() {
                return Ok((BrowserRuntimeSource::Managed, Some(ptr.version), Some(bin)));
            }
        }

        // Fallback scan for any installed runtime version directory.
        let runtimes = self.runtimes_dir()?;
        if let Ok(rd) = std::fs::read_dir(&runtimes) {
            let mut found: BTreeMap<String, PathBuf> = BTreeMap::new();
            for entry in rd.flatten() {
                let ver = entry.file_name().to_string_lossy().into_owned();
                let bin = entry.path().join(&platform).join(rel_bin);
                if bin.is_file() {
                    found.insert(ver, bin);
                }
            }
            if let Some((ver, bin)) = found.into_iter().next_back() {
                return Ok((BrowserRuntimeSource::Managed, Some(ver), Some(bin)));
            }
        }

        Ok((BrowserRuntimeSource::Missing, None, None))
    }

    pub async fn compute_storage_bytes(&self) -> (u64, u64) {
        let runtimes = self.runtimes_dir().ok();
        let profiles = self.profiles_dir().ok();
        tokio::task::spawn_blocking(move || {
            let rt = runtimes.map(|p| dir_size_bytes_sync(&p)).unwrap_or(0);
            let pf = profiles.map(|p| dir_size_bytes_sync(&p)).unwrap_or(0);
            (rt, pf)
        })
        .await
        .unwrap_or((0, 0))
    }

    pub async fn status(&self, opts: &BrowserRuntimeOptions) -> Result<BrowserRuntimeStatus> {
        let (platform, supported, unsupported_reason) = current_cft_platform();
        let (source, active_version, exe_path) =
            self.resolve_executable(opts.custom_executable_path.as_deref())?;
        let installed = exe_path.is_some();
        let (runtime_bytes, profile_bytes) = self.compute_storage_bytes().await;
        let linux_deps = match &exe_path {
            Some(p) => probe_linux_shared_libs(p).await,
            None => None,
        };

        let custom_trimmed = opts
            .custom_executable_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let custom_path_valid = custom_trimmed
            .as_deref()
            .map(|p| Self::validate_custom_executable_path(Some(p)).is_ok());
        let missing_libs = linux_deps
            .as_ref()
            .map(|d| d.missing_libs.clone())
            .unwrap_or_default();
        let install_hint = linux_deps.as_ref().and_then(|d| d.install_hint.clone());
        let public_source = match source {
            BrowserRuntimeSource::Missing => None,
            other => Some(other),
        };

        Ok(BrowserRuntimeStatus {
            platform,
            supported,
            unsupported_reason,
            installed,
            source: public_source,
            version: active_version.clone(),
            active_version,
            pinned_version: PINNED_CFT_VERSION.to_owned(),
            executable_path: exe_path.map(|p| p.to_string_lossy().into_owned()),
            custom_path: custom_trimmed.clone(),
            custom_path_valid,
            custom_executable_path: custom_trimmed,
            mirror_mode: opts.mirror_mode,
            custom_mirror_base: opts
                .custom_mirror_base
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            download_proxy: opts
                .download_proxy
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            installing: self.is_installing(),
            size_bytes: runtime_bytes,
            runtime_bytes,
            profile_bytes,
            missing_libs,
            install_hint,
            linux_deps,
        })
    }

    /// Validates a user-provided custom browser executable path before persisting to settings.
    pub fn validate_custom_executable_path(raw: Option<&str>) -> Result<Option<String>> {
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        ensure!(
            !trimmed.chars().any(char::is_control),
            "自定义浏览器路径包含非法控制字符。"
        );
        let p = Path::new(trimmed);
        ensure!(
            p.exists(),
            "指定的自定义浏览器路径不存在：{trimmed}"
        );
        #[cfg(target_os = "macos")]
        let valid = p.is_file() || (p.is_dir() && trimmed.ends_with(".app"));
        #[cfg(not(target_os = "macos"))]
        let valid = p.is_file();
        ensure!(
            valid,
            "指定的自定义浏览器路径不是可执行文件：{trimmed}"
        );
        Ok(Some(trimmed.to_owned()))
    }

    /// Installs the pinned (or explicitly specified) Chrome for Testing version for the current host.
    pub async fn install_managed(
        &self,
        version_override: Option<&str>,
        opts: &BrowserRuntimeOptions,
        on_progress: impl Fn(BrowserInstallProgress) + Send + Sync + 'static,
    ) -> Result<BrowserRuntimeStatus> {
        let (platform, supported, unsupported_reason) = current_cft_platform();
        if !supported {
            bail!(
                "{}",
                unsupported_reason.unwrap_or_else(|| format!("Unsupported platform: {platform}"))
            );
        }
        let version = match version_override.map(str::trim).filter(|s| !s.is_empty()) {
            Some(v) => validate_cft_version(v)?,
            None => PINNED_CFT_VERSION.to_owned(),
        };

        let candidates = build_download_candidates(
            &version,
            &platform,
            opts.mirror_mode,
            opts.custom_mirror_base.as_deref(),
        )?;

        let expected = if version == PINNED_CFT_VERSION {
            pinned_package(&platform).map(|pkg| ExpectedIntegrity {
                size_bytes: Some(pkg.size_bytes),
                official_md5_hex: Some(pkg.official_md5_hex.to_owned()),
                verified_sha256: pkg.verified_sha256.map(str::to_owned),
            })
        } else {
            None
        };

        let client = build_download_http_client(opts.download_proxy.as_deref())?;
        self.install_from_candidates(
            &client,
            &version,
            &platform,
            candidates,
            expected.unwrap_or(ExpectedIntegrity {
                size_bytes: None,
                official_md5_hex: None,
                verified_sha256: None,
            }),
            MIN_CFT_ARCHIVE_BYTES,
            DOWNLOAD_CHUNK_BYTES,
            DOWNLOAD_CONCURRENCY,
            Arc::new(on_progress),
        )
        .await?;

        self.status(opts).await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn install_from_candidates(
        &self,
        client: &reqwest::Client,
        version: &str,
        platform: &str,
        candidates: Vec<DownloadSource>,
        expected: ExpectedIntegrity,
        min_size_bytes: u64,
        chunk_size: u64,
        concurrency: usize,
        on_progress: Arc<dyn Fn(BrowserInstallProgress) + Send + Sync>,
    ) -> Result<PathBuf> {
        let _guard = self.install_lock.lock().await;
        let (cancel_tx, cancel_rx) = watch::channel(false);
        *self.cancel_tx.lock().unwrap_or_else(|e| e.into_inner()) = Some(cancel_tx);
        self.installing.store(true, Ordering::SeqCst);

        let downloads = self.downloads_dir()?;
        let staging_parent = self.staging_dir()?;
        let runtimes = self.runtimes_dir()?;
        fs::create_dir_all(&downloads).await?;
        fs::create_dir_all(&staging_parent).await?;
        fs::create_dir_all(&runtimes).await?;

        let part_path = downloads.join(format!("{version}-{platform}.zip.part"));
        let meta_path = downloads.join(format!("{version}-{platform}.meta.json"));
        let staging_dir = staging_parent.join(format!("{version}-{}", Uuid::new_v4()));
        let final_dir = runtimes.join(version).join(platform);

        let work: Result<PathBuf> = async {
            on_progress(BrowserInstallProgress {
                stage: BrowserInstallStage::Probing,
                version: version.to_owned(),
                platform: platform.to_owned(),
                downloaded_bytes: 0,
                total_bytes: expected.size_bytes,
                percent: None,
                speed_bytes_per_sec: 0,
                resumed_bytes: 0,
                source_label: None,
                message: "正在测速优选最快镜像源…".to_owned(),
            });

            let probed = race_probe_sources(client, candidates, min_size_bytes).await?;
            if *cancel_rx.borrow() {
                bail!("BROWSER_INSTALL_CANCELLED");
            }

            let top_label = probed[0].source.label.clone();
            download_chunked_resumable(
                client,
                &probed,
                &ChunkDownloadPlan {
                    version,
                    platform,
                    part_path: &part_path,
                    meta_path: &meta_path,
                    chunk_size,
                    concurrency,
                },
                cancel_rx.clone(),
                Arc::clone(&on_progress),
            )
            .await?;

            on_progress(BrowserInstallProgress {
                stage: BrowserInstallStage::Verifying,
                version: version.to_owned(),
                platform: platform.to_owned(),
                downloaded_bytes: probed[0].total_bytes,
                total_bytes: Some(probed[0].total_bytes),
                percent: Some(100),
                speed_bytes_per_sec: 0,
                resumed_bytes: 0,
                source_label: Some(top_label.clone()),
                message: "正在校验安装包完整性…".to_owned(),
            });

            let (actual_size, actual_sha256, actual_md5) = hash_archive_file(&part_path).await?;
            if let Err(verify_err) =
                verify_archive_integrity(actual_size, &actual_sha256, &actual_md5, &expected)
            {
                let _ = fs::remove_file(&part_path).await;
                let _ = fs::remove_file(&meta_path).await;
                return Err(verify_err);
            }

            on_progress(BrowserInstallProgress {
                stage: BrowserInstallStage::Extracting,
                version: version.to_owned(),
                platform: platform.to_owned(),
                downloaded_bytes: actual_size,
                total_bytes: Some(actual_size),
                percent: Some(0),
                speed_bytes_per_sec: 0,
                resumed_bytes: 0,
                source_label: Some(top_label.clone()),
                message: "正在安全解压浏览器内核…".to_owned(),
            });

            let part_clone = part_path.clone();
            let staging_clone = staging_dir.clone();
            let plat_clone = platform.to_owned();
            let ver_clone = version.to_owned();
            let label_clone = top_label.clone();
            let progress_clone = Arc::clone(&on_progress);
            tokio::task::spawn_blocking(move || -> Result<PathBuf> {
                let mut last_emit = Instant::now() - Duration::from_secs(1);
                extract_cft_zip_safe(&part_clone, &staging_clone, &plat_clone, |done, total| {
                    if last_emit.elapsed() >= Duration::from_millis(120) || done == total {
                        last_emit = Instant::now();
                        let pct = calc_percent(done as u64, Some(total.max(1) as u64));
                        progress_clone(BrowserInstallProgress {
                            stage: BrowserInstallStage::Extracting,
                            version: ver_clone.clone(),
                            platform: plat_clone.clone(),
                            downloaded_bytes: done as u64,
                            total_bytes: Some(total as u64),
                            percent: pct,
                            speed_bytes_per_sec: 0,
                            resumed_bytes: 0,
                            source_label: Some(label_clone.clone()),
                            message: format!("正在安全解压浏览器内核 ({done}/{total})…"),
                        });
                    }
                })
            })
            .await
            .context("ZIP extraction task panicked")??;

            clear_macos_quarantine(&staging_dir).await;
            if expected.verified_sha256.is_none() && expected.official_md5_hex.is_none() {
                verify_macos_codesign_if_applicable(&staging_dir, platform).await?;
            }

            if let Some(parent) = final_dir.parent() {
                fs::create_dir_all(parent).await?;
            }
            if fs::try_exists(&final_dir).await.unwrap_or(false) {
                fs::remove_dir_all(&final_dir).await?;
            }
            fs::rename(&staging_dir, &final_dir).await?;

            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            self.write_current_pointer(&CurrentRuntimePointer {
                version: version.to_owned(),
                platform: platform.to_owned(),
                installed_at_ms: now_ms,
            })
            .await?;

            let _ = fs::remove_file(&part_path).await;
            let _ = fs::remove_file(&meta_path).await;

            let bin_path = final_dir.join(relative_binary_path(platform)?);
            on_progress(BrowserInstallProgress {
                stage: BrowserInstallStage::Ready,
                version: version.to_owned(),
                platform: platform.to_owned(),
                downloaded_bytes: actual_size,
                total_bytes: Some(actual_size),
                percent: Some(100),
                speed_bytes_per_sec: 0,
                resumed_bytes: 0,
                source_label: Some(top_label),
                message: "浏览器内核已就绪".to_owned(),
            });
            Ok(bin_path)
        }
        .await;

        self.installing.store(false, Ordering::SeqCst);
        *self.cancel_tx.lock().unwrap_or_else(|e| e.into_inner()) = None;

        if let Err(ref err) = work {
            let _ = fs::remove_dir_all(&staging_dir).await;
            let cancelled = err.to_string().contains("BROWSER_INSTALL_CANCELLED");
            on_progress(BrowserInstallProgress {
                stage: if cancelled {
                    BrowserInstallStage::Cancelled
                } else {
                    BrowserInstallStage::Error
                },
                version: version.to_owned(),
                platform: platform.to_owned(),
                downloaded_bytes: 0,
                total_bytes: expected.size_bytes,
                percent: None,
                speed_bytes_per_sec: 0,
                resumed_bytes: 0,
                source_label: None,
                message: if cancelled {
                    "已取消下载（保留断点续传缓存）".to_owned()
                } else {
                    format!("{err:#}")
                },
            });
        }
        work
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn platform_mapping_covers_five_official_platforms_and_win_arm64_fallback() {
        assert_eq!(cft_platform_for("macos", "aarch64").0, "mac-arm64");
        assert!(cft_platform_for("macos", "aarch64").1);
        assert_eq!(cft_platform_for("macos", "x86_64").0, "mac-x64");
        assert!(cft_platform_for("macos", "x86_64").1);
        assert_eq!(cft_platform_for("windows", "x86_64").0, "win64");
        assert!(cft_platform_for("windows", "x86_64").1);
        assert_eq!(cft_platform_for("linux", "x86_64").0, "linux64");
        assert!(cft_platform_for("linux", "x86_64").1);
        assert_eq!(cft_platform_for("linux", "aarch64").0, "linux-arm64");
        assert!(cft_platform_for("linux", "aarch64").1);

        let (win_arm, supported, reason) = cft_platform_for("windows", "aarch64");
        assert_eq!(win_arm, "win-arm64");
        assert!(!supported);
        assert!(reason.unwrap().contains("自定义内核路径"));

        for plat in ["mac-arm64", "mac-x64", "win64", "linux64", "linux-arm64"] {
            let pkg = pinned_package(plat).expect("all 5 platforms pinned");
            assert!(pkg.size_bytes > MIN_CFT_ARCHIVE_BYTES);
            assert_eq!(pkg.official_md5_hex.len(), 32);
            assert!(pkg.official_md5_hex.chars().all(|c| c.is_ascii_hexdigit()));
        }
    }

    #[test]
    fn download_candidates_respect_mirror_modes_and_exclude_broken_mirrors() {
        let auto = build_download_candidates(
            PINNED_CFT_VERSION,
            "mac-arm64",
            BrowserMirrorMode::Auto,
            Some("https://mirror.corp.local/cft/"),
        )
        .unwrap();
        assert_eq!(auto.len(), 4);
        assert_eq!(
            auto[0].url,
            format!(
                "https://mirror.corp.local/cft/{PINNED_CFT_VERSION}/mac-arm64/chrome-mac-arm64.zip"
            )
        );
        assert!(auto[1].url.starts_with("https://cdn.npmmirror.com/"));
        assert!(auto[2].url.starts_with("https://registry.npmmirror.com/"));
        assert!(auto[3].url.starts_with("https://storage.googleapis.com/"));
        assert!(!auto.iter().any(|s| s.url.contains("huaweicloud")));

        assert!(
            build_download_candidates(
                PINNED_CFT_VERSION,
                "mac-arm64",
                BrowserMirrorMode::Custom,
                None
            )
            .is_err()
        );
    }

    #[test]
    fn symlink_validation_allows_framework_relative_and_blocks_escapes() {
        let ok = validate_symlink_target_within_root(
            Path::new("chrome-mac-arm64/Google Chrome for Testing.app/Contents/Frameworks/Framework.framework/Versions/Current"),
            "159.0.8154.112",
        );
        assert!(ok.is_ok());

        let rel_ok = validate_symlink_target_within_root(
            Path::new("chrome-mac-arm64/a/b/link"),
            "../c/target",
        );
        assert!(rel_ok.is_ok());

        assert!(
            validate_symlink_target_within_root(Path::new("chrome-mac-arm64/link"), "/etc/passwd")
                .is_err()
        );
        assert!(
            validate_symlink_target_within_root(
                Path::new("chrome-mac-arm64/link"),
                "../../outside"
            )
            .is_err()
        );
    }

    #[test]
    fn parses_linux_ldd_missing_libraries_and_builds_hint() {
        let sample = "\
\tlinux-vdso.so.1 (0x00007fff)
\tlibnss3.so => not found
\tlibgbm.so.1 => not found
\tlibnss3.so => not found
\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f00)
";
        let missing = parse_ldd_missing_libs(sample);
        assert_eq!(missing, vec!["libgbm.so.1", "libnss3.so"]);
        let hint = build_linux_install_hint(&missing).unwrap();
        assert!(hint.contains("apt-get"));
        assert!(hint.contains("libnss3.so"));
    }

    fn build_synthetic_cft_zip(platform: &str, with_symlink: bool) -> Vec<u8> {
        use zip::write::SimpleFileOptions;
        let mut cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(&mut cursor);

        let bin_rel = relative_binary_path(platform).unwrap();
        let mut payload = match platform {
            "mac-arm64" | "mac-x64" => vec![0xcf, 0xfa, 0xed, 0xfe],
            "win64" => b"MZ\x90\x00".to_vec(),
            _ => b"\x7fELF".to_vec(),
        };
        payload.extend_from_slice(&vec![0x42u8; 24 * 1024]);

        let opts = SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .unix_permissions(0o755);
        writer.start_file(bin_rel, opts).unwrap();
        writer.write_all(&payload).unwrap();

        if with_symlink {
            let link_path = format!("chrome-{platform}/Versions/Current");
            writer.add_symlink(link_path, "159.0", opts).unwrap();
            let target_file = format!("chrome-{platform}/Versions/159.0/data.txt");
            writer.start_file(target_file, opts).unwrap();
            writer.write_all(b"ok").unwrap();
        }
        writer.finish().unwrap();
        cursor.into_inner()
    }

    #[test]
    fn safe_extract_restores_symlink_and_validates_magic() {
        let dir = std::env::temp_dir().join(format!("anticode-cft-extract-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let zip_path = dir.join("cft.zip");
        let staging = dir.join("staging");
        let bytes = build_synthetic_cft_zip("mac-arm64", true);
        std::fs::write(&zip_path, &bytes).unwrap();

        let bin = extract_cft_zip_safe(&zip_path, &staging, "mac-arm64", |_, _| {}).unwrap();
        assert!(bin.is_file());
        #[cfg(unix)]
        {
            let link = staging.join("chrome-mac-arm64/Versions/Current");
            assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
            assert_eq!(std::fs::read_link(&link).unwrap(), Path::new("159.0"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    async fn spawn_mock_mirror_server(
        zip_bytes: Vec<u8>,
        serve_fake_html_on_path: &'static str,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let data = Arc::new(zip_bytes);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let data = Arc::clone(&data);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("/");

                    if path == serve_fake_html_on_path {
                        let html = b"<!DOCTYPE html><html><body>Mirror Portal SPA</body></html>";
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            html.len()
                        );
                        let _ = socket.write_all(hdr.as_bytes()).await;
                        let _ = socket.write_all(html).await;
                        return;
                    }

                    let range_hdr = req.lines().find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("range").then(|| v.trim())
                    });
                    if let Some(r) = range_hdr.and_then(|s| s.strip_prefix("bytes="))
                        && let Some((s_str, e_str)) = r.split_once('-')
                        && let (Ok(start), Ok(end)) =
                            (s_str.parse::<usize>(), e_str.parse::<usize>())
                        && start <= end
                        && end < data.len()
                    {
                        let slice = &data[start..=end];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Type: application/zip\r\nAccept-Ranges: bytes\r\nETag: \"mock-etag-1\"\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len(),
                            slice.len()
                        );
                        let _ = socket.write_all(hdr.as_bytes()).await;
                        let _ = socket.write_all(slice).await;
                        return;
                    }

                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    let _ = socket.write_all(hdr.as_bytes()).await;
                    let _ = socket.write_all(&data).await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn chunked_installer_blocks_fake_html_verifies_sha256_and_activates_atomically() {
        let platform = "linux64";
        let zip_bytes = build_synthetic_cft_zip(platform, false);
        let expected_sha = format_hex(&Sha256::digest(&zip_bytes));
        let expected_md5 = format_hex(&md5::compute(&zip_bytes).0);
        let expected_len = zip_bytes.len() as u64;

        let (base_url, srv_handle) = spawn_mock_mirror_server(zip_bytes, "/fake-portal").await;
        let tmp_root = std::env::temp_dir().join(format!("anticode-rt-test-{}", Uuid::new_v4()));
        let mgr = BrowserRuntimeManager::with_base_dir(tmp_root.clone());
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        let candidates = vec![
            DownloadSource {
                label: "假200门户源".to_owned(),
                url: format!("{base_url}/fake-portal"),
            },
            DownloadSource {
                label: "正常镜像源".to_owned(),
                url: format!("{base_url}/good.zip"),
            },
        ];

        let stages = Arc::new(StdMutex::new(Vec::new()));
        let stages_cb = Arc::clone(&stages);
        let bin = mgr
            .install_from_candidates(
                &client,
                "159.0.8154.112",
                platform,
                candidates,
                ExpectedIntegrity {
                    size_bytes: Some(expected_len),
                    official_md5_hex: Some(expected_md5),
                    verified_sha256: Some(expected_sha),
                },
                1024,
                2048,
                4,
                Arc::new(move |p| {
                    stages_cb.lock().unwrap().push(p.stage);
                }),
            )
            .await
            .unwrap();

        assert!(bin.is_file());
        let recorded = stages.lock().unwrap();
        assert!(recorded.contains(&BrowserInstallStage::Probing));
        assert!(recorded.contains(&BrowserInstallStage::Downloading));
        assert!(recorded.contains(&BrowserInstallStage::Verifying));
        assert!(recorded.contains(&BrowserInstallStage::Extracting));
        assert!(recorded.contains(&BrowserInstallStage::Ready));

        srv_handle.abort();
        let _ = std::fs::remove_dir_all(&tmp_root);
    }
}
