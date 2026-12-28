use crate::ssh::{self, ResolvedTarget, TargetTransport, hidden_command};
use anyhow::{Context, Result, bail};
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fmt::Write as _,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    fs,
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::Mutex,
    time::timeout,
};
use uuid::Uuid;

pub const OFFICIAL_RELEASES_URL: &str =
    "https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/releases";

pub const VERIFIED_RELEASES: &[(&str, &str, &str, bool)] = &[
    (
        "2.40.0",
        "5902526466359296",
        "00dfc9f2f7f4573eb7fc4c8f3f4d8e4117e135495e697985fd749a0e3fec3ece",
        false,
    ),
    (
        "2.40.1",
        "4785096906113024",
        "e5c07aebcdc24f2562035dcc90e30fe02be7899a4c2e77e01289af841d8d5630",
        false,
    ),
    (
        "2.42.0",
        "6194469217894400",
        "fb506c0eb38e581d4e46fe80a8c18f44cf1e74165166ace534e8aeb30400c9bc",
        false,
    ),
    (
        "2.43.0",
        "5263520628080640",
        "9f1d7e6c8a4c6b6121e47a24209f28e5756048e998f7d4c9a111006170bb97f7",
        true,
    ),
];

pub fn latest_verified_version() -> &'static str {
    VERIFIED_RELEASES
        .iter()
        .find(|r| r.3)
        .or_else(|| VERIFIED_RELEASES.last())
        .unwrap()
        .0
}

pub fn verified_releases() -> Vec<LsReleaseItem> {
    VERIFIED_RELEASES
        .iter()
        .map(
            |&(version, execution_id, sha256, recommended)| LsReleaseItem {
                version: version.to_owned(),
                execution_id: execution_id.to_owned(),
                verified: true,
                sha256: Some(sha256.to_owned()),
                recommended,
            },
        )
        .collect()
}

pub const VERIFIED_WINDOWS_SHA256: &[(&str, &str)] = &[
    (
        "2.40.0",
        "9120f81fc34ad378eabe75d378384c25397c9d8c1a58cc0de1538afad9e49489",
    ),
    (
        "2.40.1",
        "ba3ffebc12424e1232275f1b64f5b580ccd0fa7faef214943442697865748feb",
    ),
    (
        "2.42.0",
        "2d697d329d0653b2cc0252898e2bf59e877d977aa9e53e554c89f8a6dc91073c",
    ),
    (
        "2.43.0",
        "549edf224263ae64d0fda3c66f7d27357f207b6260d9d6e023fc3400e584f3d8",
    ),
];

pub const VERIFIED_LINUX_ARM64_SHA256: &[(&str, &str)] = &[
    (
        "2.40.0",
        "e8d412173eb72233a753079c8967026b17f7e555eb9cb4281db0a1ede785fa83",
    ),
    (
        "2.40.1",
        "dc13c681174fb448e73360110d0ebd3b1d4b814e5ec98331ebc43d91c0315a3c",
    ),
    (
        "2.42.0",
        "163a4ac3feaa13251d9a8a27017bea12ce3ce89e8896eb16efc57b20e99a4d26",
    ),
    (
        "2.43.0",
        "8da1efd51691f39cd0cdd6c51904fc176861fc2b7a65de89a76882cc8273e6a5",
    ),
];

pub const VERIFIED_MACOS_ARM64_SHA256: &[(&str, &str)] = &[
    (
        "2.40.0",
        "b24bcf18cf32821ab1ceff18f9c7bd3f5298f2eb83c7af7ec9f037f29f76c5c8",
    ),
    (
        "2.40.1",
        "0855980ab5e82b244b26006e4bcafdea8d90b7bcbd0d2b3c97401f2bb7f529f8",
    ),
    (
        "2.42.0",
        "9280007552372f173c275e62891deec87361f016411e28ee97007771ec5cda81",
    ),
    (
        "2.43.0",
        "f99dd61feaf00864f1a22759ff58969b4b9329b81f28ceaef5b24665b5b8fa30",
    ),
];

pub const VERIFIED_MACOS_X64_SHA256: &[(&str, &str)] = &[
    (
        "2.40.0",
        "22e0b2e6c2764660190a32e53d8c2ffa97de6167204471f22945ebd7ce3eb35b",
    ),
    (
        "2.40.1",
        "13aa87af1f3289e6ea09d9e9d3341350e9375844193e6ae78e09105e4ade8b3a",
    ),
    (
        "2.42.0",
        "4467cb0f9346a5978bcb0f954f445c78bd1bc16f9bbdb33fe5423d785855fbfd",
    ),
    (
        "2.43.0",
        "d154650cbfdc83cfa1710fad0b0b321b76f3e42e99f1e2aa3dbe4d05ff9b5a69",
    ),
];

pub fn windows_verified_sha256(version: &str) -> Option<&'static str> {
    VERIFIED_WINDOWS_SHA256
        .iter()
        .find(|&&(v, _)| v == version)
        .map(|&(_, sha)| sha)
}

pub fn linux_arm64_verified_sha256(version: &str) -> Option<&'static str> {
    VERIFIED_LINUX_ARM64_SHA256
        .iter()
        .find(|&&(v, _)| v == version)
        .map(|&(_, sha)| sha)
}

pub fn macos_arm64_verified_sha256(version: &str) -> Option<&'static str> {
    VERIFIED_MACOS_ARM64_SHA256
        .iter()
        .find(|&&(v, _)| v == version)
        .map(|&(_, sha)| sha)
}

pub fn macos_x64_verified_sha256(version: &str) -> Option<&'static str> {
    VERIFIED_MACOS_X64_SHA256
        .iter()
        .find(|&&(v, _)| v == version)
        .map(|&(_, sha)| sha)
}

pub fn linux_download_url(version: &str, execution_id: &str) -> String {
    format!(
        "https://storage.googleapis.com/antigravity-public/antigravity-hub/{version}-{execution_id}/unsigned/language_server-linux-x64"
    )
}

pub fn linux_arm64_download_url(version: &str, execution_id: &str) -> String {
    format!(
        "https://storage.googleapis.com/antigravity-public/antigravity-hub/{version}-{execution_id}/unsigned/language_server-linux-arm64"
    )
}

pub fn windows_installer_url(version: &str, execution_id: &str) -> String {
    format!(
        "https://storage.googleapis.com/antigravity-public/antigravity-hub/{version}-{execution_id}/windows-x64/Antigravity-x64.exe"
    )
}

pub fn macos_arm64_archive_url(version: &str, execution_id: &str) -> String {
    format!(
        "https://storage.googleapis.com/antigravity-public/antigravity-hub/{version}-{execution_id}/darwin-arm/Antigravity.zip"
    )
}

pub fn macos_x64_archive_url(version: &str, execution_id: &str) -> String {
    format!(
        "https://storage.googleapis.com/antigravity-public/antigravity-hub/{version}-{execution_id}/darwin-x64/Antigravity.zip"
    )
}

pub fn match_verified_sha256(sha256: &str) -> Option<&'static str> {
    let normalized = sha256.trim().to_ascii_lowercase();
    VERIFIED_RELEASES
        .iter()
        .find(|&&(_, _, expected, _)| expected == normalized)
        .map(|&(version, _, _, _)| version)
        .or_else(|| {
            VERIFIED_LINUX_ARM64_SHA256
                .iter()
                .find(|&&(_, expected)| expected == normalized)
                .map(|&(version, _)| version)
        })
        .or_else(|| {
            VERIFIED_WINDOWS_SHA256
                .iter()
                .find(|&&(_, expected)| expected == normalized)
                .map(|&(version, _)| version)
        })
        .or_else(|| {
            VERIFIED_MACOS_ARM64_SHA256
                .iter()
                .find(|&&(_, expected)| expected == normalized)
                .map(|&(version, _)| version)
        })
        .or_else(|| {
            VERIFIED_MACOS_X64_SHA256
                .iter()
                .find(|&&(_, expected)| expected == normalized)
                .map(|&(version, _)| version)
        })
}

pub fn is_older_than_latest(current: &str) -> bool {
    let Some(cur) = parse_version_tuple(current) else {
        return false;
    };
    let Some(latest) = parse_version_tuple(latest_verified_version()) else {
        return false;
    };
    cur < latest
}

fn parse_version_tuple(version: &str) -> Option<Vec<u64>> {
    let trimmed = version.trim().trim_start_matches('v');
    if trimmed.is_empty() {
        return None;
    }
    let parts: Option<Vec<u64>> = trimmed
        .split('.')
        .map(|part| part.parse::<u64>().ok())
        .collect();
    parts.filter(|v| !v.is_empty())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LsReleaseItem {
    pub version: String,
    pub execution_id: String,
    pub verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub recommended: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InstalledLsSource {
    Managed,
    Imported,
    Custom,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledLsVersion {
    pub version: String,
    pub path: String,
    pub size_bytes: u64,
    pub active: bool,
    pub source: InstalledLsSource,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialLsCandidate {
    pub path: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_version: Option<String>,
    pub size_bytes: u64,
    #[serde(default)]
    pub already_imported: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LsStatus {
    pub host: String,
    pub platform: String,
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_path: Option<String>,
    pub installed: Vec<InstalledLsVersion>,
    pub official_candidates: Vec<OfficialLsCandidate>,
    pub verified_releases: Vec<LsReleaseItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LsInstallStage {
    Probing,
    Downloading,
    Extracting,
    Verifying,
    Activating,
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LsInstallProgress {
    pub stage: LsInstallStage,
    pub version: String,
    pub downloaded_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    pub message: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostLsConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    custom_path: Option<String>,
    #[serde(default)]
    imported_versions: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LsConfigFile {
    #[serde(default)]
    hosts: BTreeMap<String, HostLsConfig>,
}

pub fn validate_version(version: &str) -> Result<String> {
    let v = version.trim();
    if v.is_empty()
        || v.len() > 64
        || v.starts_with('.')
        || v.contains("..")
        || !v
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        bail!("Invalid language server version '{version}'.");
    }
    Ok(v.to_owned())
}

fn validate_execution_id(id: &str) -> Result<String> {
    let id = id.trim();
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        bail!("Invalid execution ID '{id}'.");
    }
    Ok(id.to_owned())
}

fn format_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn calc_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&t| t > 0)?;
    let pct = ((downloaded as u128).saturating_mul(100) / (total as u128)).min(100) as u8;
    Some(pct)
}

async fn sha256_file(path: &Path) -> Result<String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<String> {
        use std::io::Read as _;
        let mut file = std::fs::File::open(&path)
            .with_context(|| format!("Opening {} for SHA-256", path.display()))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let read = file.read(&mut buf)?;
            if read == 0 {
                break;
            }
            hasher.update(&buf[..read]);
        }
        Ok(format_hex(&hasher.finalize()))
    })
    .await
    .context("SHA-256 worker task failed")?
}

fn canonical_os_arch(raw_os: &str, raw_arch: &str) -> (String, String) {
    let os_lower = raw_os.trim().to_ascii_lowercase();
    let arch_lower = raw_arch.trim().to_ascii_lowercase();
    let os = match os_lower.as_str() {
        "linux" => "linux",
        "darwin" | "macos" => "darwin",
        "windows" | "win32" | "mingw" => "windows",
        other => other,
    };
    let arch = match arch_lower.as_str() {
        "x86_64" | "amd64" => "x86_64",
        "aarch64" | "arm64" => "arm64",
        other => other,
    };
    (os.to_owned(), arch.to_owned())
}

fn normalize_platform(raw_os: &str, raw_arch: &str) -> (String, bool, Option<String>) {
    let (os, arch) = canonical_os_arch(raw_os, raw_arch);
    let platform = format!("{os}/{arch}");
    match (os.as_str(), arch.as_str()) {
        ("linux", "x86_64")
        | ("linux", "arm64")
        | ("windows", "x86_64")
        | ("darwin", "arm64")
        | ("darwin", "x86_64") => (platform, true, None),
        ("windows", _) => (
            platform,
            false,
            Some(
                "当前 Windows 架构暂不支持在线自动提取语言服务器。请导入本机官方 Antigravity、配置自定义 LS 路径，或使用内置 WSL 目标。"
                    .to_owned(),
            ),
        ),
        ("darwin", _) => (
            platform,
            false,
            Some(
                "当前 macOS 架构暂不支持在线自动提取语言服务器。请导入本机官方 Antigravity.app 或配置自定义 LS 路径。"
                    .to_owned(),
            ),
        ),
        _ => (
            platform.clone(),
            false,
            Some(format!(
                "当前平台 ({platform}) 暂不支持直接下载预编译的 linux/x86_64 或 linux/arm64 语言服务器，可配置自定义 LS 路径。"
            )),
        ),
    }
}

fn normalize_remote_platform(raw_os: &str, raw_arch: &str) -> (String, bool, Option<String>) {
    let (os, arch) = canonical_os_arch(raw_os, raw_arch);
    let platform = format!("{os}/{arch}");
    match (os.as_str(), arch.as_str()) {
        ("linux", "x86_64") | ("linux", "arm64") => (platform, true, None),
        _ => (
            platform.clone(),
            false,
            Some(format!(
                "远程主机平台 ({platform}) 暂不支持在线下载语言服务器（仅支持 Linux x86_64 / arm64），请使用免下载导入或配置自定义 LS 路径。"
            )),
        ),
    }
}

pub fn merge_official_releases(raw: &Value) -> Vec<LsReleaseItem> {
    let mut items = verified_releases();
    let mut seen: HashSet<String> = items.iter().map(|i| i.version.clone()).collect();

    let mut extracted: Vec<(String, String)> = Vec::new();
    let collect_entry = |entry: &Value, out: &mut Vec<(String, String)>| {
        if let Some(text) = entry.as_str() {
            if let Some((ver, exec)) = text.split_once('-') {
                out.push((ver.trim().to_owned(), exec.trim().to_owned()));
            }
            return;
        }
        let Some(obj) = entry.as_object() else {
            return;
        };
        let raw_ver = ["version", "tag", "name", "release"]
            .into_iter()
            .find_map(|k| obj.get(k).and_then(Value::as_str))
            .map(str::trim);
        let raw_exec = [
            "executionId",
            "execution_id",
            "buildId",
            "build_id",
            "build",
            "id",
        ]
        .into_iter()
        .find_map(|k| {
            obj.get(k).and_then(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .or_else(|| v.as_u64().map(|n| n.to_string()))
            })
        });
        match (raw_ver, raw_exec) {
            (Some(ver), Some(exec)) if !ver.is_empty() && !exec.is_empty() => {
                out.push((ver.to_owned(), exec));
            }
            (Some(combined), None) => {
                if let Some((ver, exec)) = combined.split_once('-') {
                    out.push((ver.trim().to_owned(), exec.trim().to_owned()));
                }
            }
            _ => {}
        }
    };

    if let Some(array) = raw.as_array() {
        for entry in array {
            collect_entry(entry, &mut extracted);
        }
    } else if let Some(obj) = raw.as_object() {
        let nested = ["releases", "versions", "items", "data"]
            .into_iter()
            .find_map(|k| obj.get(k).and_then(Value::as_array));
        if let Some(array) = nested {
            for entry in array {
                collect_entry(entry, &mut extracted);
            }
        } else {
            for (k, v) in obj {
                if let Some(exec) = v
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| v.as_u64().map(|n| n.to_string()))
                {
                    extracted.push((k.clone(), exec));
                } else if let Some(inner) = v.as_object() {
                    let exec = ["executionId", "execution_id", "buildId", "build", "id"]
                        .into_iter()
                        .find_map(|field| {
                            inner.get(field).and_then(|val| {
                                val.as_str()
                                    .map(str::to_owned)
                                    .or_else(|| val.as_u64().map(|n| n.to_string()))
                            })
                        });
                    if let Some(exec) = exec {
                        extracted.push((k.clone(), exec));
                    }
                }
            }
        }
    }

    for (ver, exec) in extracted {
        let Ok(ver) = validate_version(&ver) else {
            continue;
        };
        let Ok(exec) = validate_execution_id(&exec) else {
            continue;
        };
        if seen.insert(ver.clone()) {
            items.push(LsReleaseItem {
                version: ver,
                execution_id: exec,
                verified: false,
                sha256: None,
                recommended: false,
            });
        }
    }

    items.sort_by(|a, b| {
        let ta = parse_version_tuple(&a.version);
        let tb = parse_version_tuple(&b.version);
        tb.cmp(&ta).then_with(|| b.version.cmp(&a.version))
    });
    items
}

fn apply_ls_proxy_to_client_builder(
    builder: reqwest::ClientBuilder,
    proxy: &ssh::LsProxyConfig,
) -> Result<reqwest::ClientBuilder> {
    let eff = proxy.effective();
    match eff.mode {
        ssh::LsProxyMode::System => Ok(builder),
        ssh::LsProxyMode::Direct => Ok(builder.no_proxy()),
        ssh::LsProxyMode::Custom => {
            let mut reqwest_proxy =
                reqwest::Proxy::all(&eff.url).context("配置语言服务器独立代理失败")?;
            let merged = ssh::merge_no_proxy_with_loopback(&eff.no_proxy);
            if let Some(np) = reqwest::NoProxy::from_string(&merged) {
                reqwest_proxy = reqwest_proxy.no_proxy(Some(np));
            }
            Ok(builder.no_proxy().proxy(reqwest_proxy))
        }
    }
}

pub async fn fetch_official_releases(proxy: &ssh::LsProxyConfig) -> Result<Vec<LsReleaseItem>> {
    let client = apply_ls_proxy_to_client_builder(
        reqwest::Client::builder().timeout(Duration::from_secs(15)),
        proxy,
    )?
    .build()?;
    let response = client
        .get(OFFICIAL_RELEASES_URL)
        .send()
        .await
        .context("Fetching official Antigravity releases")?
        .error_for_status()
        .context("Official releases endpoint returned an error")?;
    let raw: Value = response
        .json()
        .await
        .context("Parsing official releases JSON")?;
    Ok(merge_official_releases(&raw))
}

#[derive(Clone)]
pub struct LsManager {
    config_dir: PathBuf,
    io_lock: Arc<Mutex<()>>,
    local_home_override: Option<PathBuf>,
}

impl LsManager {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            io_lock: Arc::new(Mutex::new(())),
            local_home_override: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_local_home(config_dir: PathBuf, local_home: PathBuf) -> Self {
        Self {
            config_dir,
            io_lock: Arc::new(Mutex::new(())),
            local_home_override: Some(local_home),
        }
    }

    fn config_path(&self) -> PathBuf {
        self.config_dir.join("ls_config.json")
    }

    fn local_home(&self) -> Result<PathBuf> {
        if let Some(home) = &self.local_home_override {
            return Ok(home.clone());
        }
        std::env::home_dir().context("Could not find home directory")
    }

    fn local_base(&self) -> Result<PathBuf> {
        Ok(self.local_home()?.join(".antigravity-desktop"))
    }

    fn local_bin_name() -> &'static str {
        #[cfg(windows)]
        {
            "language_server.exe"
        }
        #[cfg(not(windows))]
        {
            "language_server"
        }
    }

    async fn read_config_unlocked(&self) -> Result<LsConfigFile> {
        match fs::read(self.config_path()).await {
            Ok(bytes) => serde_json::from_slice(&bytes).context("Invalid ls_config.json"),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(LsConfigFile::default()),
            Err(err) => Err(err).context("Reading ls_config.json"),
        }
    }

    async fn write_config_unlocked(&self, cfg: &LsConfigFile) -> Result<()> {
        if let Some(parent) = self.config_path().parent() {
            fs::create_dir_all(parent).await?;
        }
        let tmp = self
            .config_path()
            .with_extension(format!("{}.tmp", Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(cfg)?;
        fs::write(&tmp, bytes).await?;
        if let Err(err) = fs::rename(&tmp, self.config_path()).await {
            let _ = fs::remove_file(&tmp).await;
            return Err(err.into());
        }
        Ok(())
    }

    async fn host_config(&self, host: &str) -> Result<HostLsConfig> {
        let _guard = self.io_lock.lock().await;
        Ok(self
            .read_config_unlocked()
            .await?
            .hosts
            .get(host)
            .cloned()
            .unwrap_or_default())
    }

    pub async fn custom_path(&self, host: &str) -> Result<Option<String>> {
        Ok(self.host_config(host).await?.custom_path)
    }

    pub async fn rename_host(&self, old_alias: &str, new_alias: &str) -> Result<()> {
        let _guard = self.io_lock.lock().await;
        let mut cfg = self.read_config_unlocked().await?;
        if let Some(entry) = cfg.hosts.remove(old_alias) {
            cfg.hosts.insert(new_alias.to_owned(), entry);
            self.write_config_unlocked(&cfg).await?;
        }
        Ok(())
    }

    pub async fn remove_host(&self, alias: &str) -> Result<()> {
        let _guard = self.io_lock.lock().await;
        let mut cfg = self.read_config_unlocked().await?;
        if cfg.hosts.remove(alias).is_some() {
            self.write_config_unlocked(&cfg).await?;
        }
        Ok(())
    }

    async fn mark_imported(&self, host: &str, version: &str) -> Result<()> {
        let _guard = self.io_lock.lock().await;
        let mut cfg = self.read_config_unlocked().await?;
        let entry = cfg.hosts.entry(host.to_owned()).or_default();
        if !entry.imported_versions.iter().any(|v| v == version) {
            entry.imported_versions.push(version.to_owned());
        }
        self.write_config_unlocked(&cfg).await
    }

    async fn unmark_imported(&self, host: &str, version: &str) -> Result<()> {
        let _guard = self.io_lock.lock().await;
        let mut cfg = self.read_config_unlocked().await?;
        if let Some(entry) = cfg.hosts.get_mut(host) {
            let before = entry.imported_versions.len();
            entry.imported_versions.retain(|v| v != version);
            if entry.imported_versions.len() != before {
                self.write_config_unlocked(&cfg).await?;
            }
        }
        Ok(())
    }

    async fn clear_custom_path_internal(&self, host: &str) -> Result<()> {
        let _guard = self.io_lock.lock().await;
        let mut cfg = self.read_config_unlocked().await?;
        if let Some(entry) = cfg.hosts.get_mut(host)
            && entry.custom_path.take().is_some()
        {
            self.write_config_unlocked(&cfg).await?;
        }
        Ok(())
    }

    pub async fn set_custom_path(
        &self,
        target: &ResolvedTarget,
        path: Option<&str>,
    ) -> Result<LsStatus> {
        let normalized = path
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(str::to_owned);
        if let Some(ref p) = normalized
            && p.chars().any(char::is_control)
        {
            bail!("Custom language server path contains invalid characters.");
        }
        {
            let _guard = self.io_lock.lock().await;
            let mut cfg = self.read_config_unlocked().await?;
            let entry = cfg.hosts.entry(target.host.alias.clone()).or_default();
            entry.custom_path = normalized;
            self.write_config_unlocked(&cfg).await?;
        }
        Box::pin(self.status(target)).await
    }

    pub async fn status(&self, target: &ResolvedTarget) -> Result<LsStatus> {
        let host_cfg = self.host_config(&target.host.alias).await?;
        match &target.transport {
            TargetTransport::Local => {
                Box::pin(self.status_local(&target.host.alias, &host_cfg)).await
            }
            TargetTransport::Wsl { distro } => {
                Box::pin(self.status_remote_shell(
                    &target.host.alias,
                    RemoteShellTarget::Wsl(distro),
                    &host_cfg,
                ))
                .await
            }
            TargetTransport::Ssh(settings) => {
                Box::pin(self.status_remote_shell(
                    &target.host.alias,
                    RemoteShellTarget::Ssh(settings),
                    &host_cfg,
                ))
                .await
            }
        }
    }

    async fn status_local(&self, host: &str, host_cfg: &HostLsConfig) -> Result<LsStatus> {
        let (platform, supported, unsupported_reason) =
            normalize_platform(std::env::consts::OS, std::env::consts::ARCH);
        let base = self.local_base()?;
        let bin_name = Self::local_bin_name();

        let marker_version = fs::read_to_string(base.join("installed-version"))
            .await
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        let mut installed = Vec::new();
        let mut seen_versions = HashSet::new();

        // Scan ~/.antigravity-desktop/versions/<ver>/<bin_name>
        let versions_dir = base.join("versions");
        if let Ok(mut entries) = fs::read_dir(&versions_dir).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let Ok(file_type) = entry.file_type().await else {
                    continue;
                };
                if !file_type.is_dir() {
                    continue;
                }
                let ver = entry.file_name().to_string_lossy().into_owned();
                let bin_path = entry.path().join(bin_name);
                let Ok(meta) = fs::metadata(&bin_path).await else {
                    continue;
                };
                if !meta.is_file() {
                    continue;
                }
                let source_marker = fs::read_to_string(entry.path().join(".source"))
                    .await
                    .ok()
                    .map(|s| s.trim().to_owned());
                let is_imported = source_marker.as_deref() == Some("imported")
                    || host_cfg.imported_versions.iter().any(|v| v == &ver);
                seen_versions.insert(ver.clone());
                installed.push(InstalledLsVersion {
                    active: host_cfg.custom_path.is_none()
                        && marker_version.as_deref() == Some(ver.as_str()),
                    version: ver,
                    path: bin_path.to_string_lossy().into_owned(),
                    size_bytes: meta.len(),
                    source: if is_imported {
                        InstalledLsSource::Imported
                    } else {
                        InstalledLsSource::Managed
                    },
                });
            }
        }

        // Scan legacy ~/.antigravity-desktop/language_server-<ver>
        if let Ok(mut entries) = fs::read_dir(&base).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let name = entry.file_name().to_string_lossy().into_owned();
                let Some(ver) = name.strip_prefix("language_server-") else {
                    continue;
                };
                if ver.is_empty() || seen_versions.contains(ver) {
                    continue;
                }
                let Ok(meta) = entry.metadata().await else {
                    continue;
                };
                if !meta.is_file() {
                    continue;
                }
                seen_versions.insert(ver.to_owned());
                installed.push(InstalledLsVersion {
                    active: host_cfg.custom_path.is_none()
                        && marker_version.as_deref() == Some(ver),
                    version: ver.to_owned(),
                    path: entry.path().to_string_lossy().into_owned(),
                    size_bytes: meta.len(),
                    source: InstalledLsSource::Managed,
                });
            }
        }

        installed.sort_by(|a, b| {
            let ta = parse_version_tuple(&a.version);
            let tb = parse_version_tuple(&b.version);
            tb.cmp(&ta).then_with(|| b.version.cmp(&a.version))
        });

        let active_version = if let Some(custom) = &host_cfg.custom_path {
            let size_bytes = fs::metadata(custom).await.map(|m| m.len()).unwrap_or(0);
            installed.insert(
                0,
                InstalledLsVersion {
                    version: "custom".to_owned(),
                    path: custom.clone(),
                    size_bytes,
                    active: true,
                    source: InstalledLsSource::Custom,
                },
            );
            Some("custom".to_owned())
        } else {
            marker_version
        };

        let official_candidates = self.scan_local_official_candidates(&seen_versions).await;

        Ok(LsStatus {
            host: host.to_owned(),
            platform,
            supported,
            unsupported_reason,
            active_version,
            custom_path: host_cfg.custom_path.clone(),
            installed,
            official_candidates,
            verified_releases: verified_releases(),
        })
    }

    async fn scan_local_official_candidates(
        &self,
        installed_versions: &HashSet<String>,
    ) -> Vec<OfficialLsCandidate> {
        let mut candidates = Vec::new();
        let Ok(home) = self.local_home() else {
            return candidates;
        };

        #[cfg(target_os = "windows")]
        {
            let mut paths: Vec<(&str, PathBuf)> = Vec::new();
            if let Ok(local_app_data) = std::env::var("LOCALAPPDATA")
                && !local_app_data.is_empty()
            {
                let programs = PathBuf::from(local_app_data).join("Programs");
                paths.push((
                    "Antigravity (用户安装)",
                    programs
                        .join("Antigravity")
                        .join("resources")
                        .join("bin")
                        .join("language_server.exe"),
                ));
                paths.push((
                    "Antigravity Insiders (用户安装)",
                    programs
                        .join("Antigravity Insiders")
                        .join("resources")
                        .join("bin")
                        .join("language_server.exe"),
                ));
                paths.push((
                    "Antigravity Insiders (用户安装)",
                    programs
                        .join("Antigravity - Insiders")
                        .join("resources")
                        .join("bin")
                        .join("language_server.exe"),
                ));
            }
            paths.push((
                "Antigravity (系统安装)",
                PathBuf::from(r"C:\Program Files\Antigravity\resources\bin\language_server.exe"),
            ));
            paths.push((
                "Antigravity Insiders (系统安装)",
                PathBuf::from(
                    r"C:\Program Files\Antigravity Insiders\resources\bin\language_server.exe",
                ),
            ));
            paths.push((
                "Antigravity Insiders (系统安装)",
                PathBuf::from(
                    r"C:\Program Files\Antigravity - Insiders\resources\bin\language_server.exe",
                ),
            ));
            for (label, path) in paths {
                if let Ok(meta) = fs::metadata(&path).await
                    && meta.is_file()
                {
                    let hash = sha256_file(&path).await.ok();
                    let matched_version = hash
                        .as_deref()
                        .and_then(match_verified_sha256)
                        .map(str::to_owned)
                        .or_else(|| detect_official_bundle_version(&path));
                    let imported_fallback = hash
                        .as_deref()
                        .map(|h| format!("imported-{}", &h[..8.min(h.len())]));
                    let already_imported = matched_version
                        .as_deref()
                        .is_some_and(|v| installed_versions.contains(v))
                        || imported_fallback
                            .as_deref()
                            .is_some_and(|v| installed_versions.contains(v));
                    candidates.push(OfficialLsCandidate {
                        path: path.to_string_lossy().into_owned(),
                        label: label.to_owned(),
                        matched_version,
                        size_bytes: meta.len(),
                        already_imported,
                    });
                }
            }
            let _ = home;
        }

        #[cfg(target_os = "macos")]
        {
            let paths = [
                (
                    "Antigravity.app (/Applications)",
                    PathBuf::from(
                        "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
                    ),
                ),
                (
                    "Antigravity.app (~/Applications)",
                    home.join(
                        "Applications/Antigravity.app/Contents/Resources/bin/language_server",
                    ),
                ),
                (
                    "Antigravity Insiders.app (/Applications)",
                    PathBuf::from(
                        "/Applications/Antigravity Insiders.app/Contents/Resources/bin/language_server",
                    ),
                ),
                (
                    "Antigravity Insiders.app (~/Applications)",
                    home.join(
                        "Applications/Antigravity Insiders.app/Contents/Resources/bin/language_server",
                    ),
                ),
                (
                    "Antigravity - Insiders.app (/Applications)",
                    PathBuf::from(
                        "/Applications/Antigravity - Insiders.app/Contents/Resources/bin/language_server",
                    ),
                ),
                (
                    "Antigravity - Insiders.app (~/Applications)",
                    home.join(
                        "Applications/Antigravity - Insiders.app/Contents/Resources/bin/language_server",
                    ),
                ),
            ];
            for (label, path) in paths {
                if let Ok(meta) = fs::metadata(&path).await
                    && meta.is_file()
                {
                    let hash = sha256_file(&path).await.ok();
                    let matched_version = hash
                        .as_deref()
                        .and_then(match_verified_sha256)
                        .map(str::to_owned)
                        .or_else(|| detect_official_bundle_version(&path));
                    let imported_fallback = hash
                        .as_deref()
                        .map(|h| format!("imported-{}", &h[..8.min(h.len())]));
                    let already_imported = matched_version
                        .as_deref()
                        .is_some_and(|v| installed_versions.contains(v))
                        || imported_fallback
                            .as_deref()
                            .is_some_and(|v| installed_versions.contains(v));
                    candidates.push(OfficialLsCandidate {
                        path: path.to_string_lossy().into_owned(),
                        label: label.to_owned(),
                        matched_version,
                        size_bytes: meta.len(),
                        already_imported,
                    });
                }
            }
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let roots = [
                (
                    "Antigravity Hub Server",
                    home.join(".antigravity-hub-server"),
                ),
                (
                    "Antigravity IDE Server",
                    home.join(".antigravity-ide-server"),
                ),
                ("Antigravity Server", home.join(".antigravity-server")),
                (
                    "Antigravity Insiders Hub Server",
                    home.join(".antigravity-insiders-hub-server"),
                ),
                (
                    "Antigravity Insiders IDE Server",
                    home.join(".antigravity-insiders-ide-server"),
                ),
                (
                    "Antigravity Insiders Server",
                    home.join(".antigravity-insiders-server"),
                ),
            ];
            let mut found_paths = Vec::new();
            for (label, root) in roots {
                collect_named_files(&root, "language_server", 4, &mut |path| {
                    found_paths.push((label, path));
                });
            }
            for (label, path) in found_paths {
                if let Ok(meta) = fs::metadata(&path).await
                    && meta.is_file()
                {
                    let hash = sha256_file(&path).await.ok();
                    let matched_version = hash
                        .as_deref()
                        .and_then(match_verified_sha256)
                        .map(str::to_owned)
                        .or_else(|| detect_official_bundle_version(&path));
                    let imported_fallback = hash
                        .as_deref()
                        .map(|h| format!("imported-{}", &h[..8.min(h.len())]));
                    let already_imported = matched_version
                        .as_deref()
                        .is_some_and(|v| installed_versions.contains(v))
                        || imported_fallback
                            .as_deref()
                            .is_some_and(|v| installed_versions.contains(v));
                    candidates.push(OfficialLsCandidate {
                        path: path.to_string_lossy().into_owned(),
                        label: label.to_owned(),
                        matched_version,
                        size_bytes: meta.len(),
                        already_imported,
                    });
                }
            }
        }

        candidates
    }

    async fn status_remote_shell(
        &self,
        host: &str,
        target: RemoteShellTarget<'_>,
        host_cfg: &HostLsConfig,
    ) -> Result<LsStatus> {
        let script = r#"
base="$HOME/.antigravity-desktop"
custom_path="$1"
printf 'PLATFORM\t%s\t%s\n' "$(uname -s 2>/dev/null || echo unknown)" "$(uname -m 2>/dev/null || echo unknown)"
if [ -f "$base/installed-version" ]; then
    active=$(tr -d '\r\n' < "$base/installed-version")
    [ -n "$active" ] && printf 'ACTIVE\t%s\n' "$active"
fi
if [ -d "$base/versions" ]; then
    for dir in "$base/versions"/*; do
        [ -d "$dir" ] || continue
        ver=$(basename "$dir")
        bin="$dir/language_server"
        [ -f "$bin" ] || continue
        size=$(wc -c < "$bin" 2>/dev/null | tr -d ' ')
        src="managed"
        if [ -f "$dir/.source" ]; then
            s=$(tr -d '\r\n' < "$dir/.source")
            [ "$s" = "imported" ] && src="imported"
        fi
        printf 'INSTALLED\t%s\t%s\t%s\t%s\n' "$ver" "$bin" "${size:-0}" "$src"
    done
fi
for legacy in "$base"/language_server-*; do
    [ -f "$legacy" ] || continue
    ver=$(basename "$legacy" | sed 's/^language_server-//')
    [ -n "$ver" ] || continue
    size=$(wc -c < "$legacy" 2>/dev/null | tr -d ' ')
    printf 'LEGACY\t%s\t%s\t%s\n' "$ver" "$legacy" "${size:-0}"
done
if [ -n "$custom_path" ] && [ -f "$custom_path" ]; then
    size=$(wc -c < "$custom_path" 2>/dev/null | tr -d ' ')
    printf 'CUSTOM\t%s\n' "${size:-0}"
fi
scan_root() {
    label="$1"
    root="$2"
    [ -d "$root" ] || return 0
    find "$root" -maxdepth 4 -type f -name language_server 2>/dev/null | while IFS= read -r p; do
        size=$(wc -c < "$p" 2>/dev/null | tr -d ' ')
        sha=$(sha256sum "$p" 2>/dev/null | awk '{print $1}')
        printf 'CANDIDATE\t%s\t%s\t%s\t%s\n' "$label" "$p" "${size:-0}" "${sha:-}"
    done
}
scan_root "Antigravity Hub Server" "$HOME/.antigravity-hub-server"
scan_root "Antigravity IDE Server" "$HOME/.antigravity-ide-server"
scan_root "Antigravity Server" "$HOME/.antigravity-server"
scan_root "Antigravity Insiders Hub Server" "$HOME/.antigravity-insiders-hub-server"
scan_root "Antigravity Insiders IDE Server" "$HOME/.antigravity-insiders-ide-server"
scan_root "Antigravity Insiders Server" "$HOME/.antigravity-insiders-server"
"#;
        let custom_arg = host_cfg.custom_path.as_deref().unwrap_or("");
        let (code, stdout, stderr) =
            run_remote_shell(target, script, &[custom_arg], Duration::from_secs(30)).await?;
        if code != 0 && stdout.trim().is_empty() {
            bail!(
                "Failed to inspect language server status: {}",
                stderr.trim()
            );
        }
        Ok(parse_remote_probe_output(host, &stdout, host_cfg))
    }

    pub async fn install(
        &self,
        target: &ResolvedTarget,
        version: &str,
        execution_id: Option<&str>,
        proxy: &ssh::LsProxyConfig,
        on_progress: impl Fn(LsInstallProgress) + Send + Sync + 'static,
    ) -> Result<LsStatus> {
        let version = validate_version(version)?;
        let (exec_id, expected_sha) = if let Some(&(_, built_exec, sha, _)) =
            VERIFIED_RELEASES.iter().find(|&&(v, _, _, _)| v == version)
        {
            (built_exec.to_owned(), Some(sha.to_owned()))
        } else {
            let exec = execution_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .context("An executionId is required to install non-built-in official releases.")?;
            (validate_execution_id(exec)?, None)
        };
        let x64_url = linux_download_url(&version, &exec_id);
        let arm64_url = linux_arm64_download_url(&version, &exec_id);
        let arm64_sha = expected_sha
            .as_ref()
            .and_then(|_| linux_arm64_verified_sha256(&version));
        let on_progress = Arc::new(on_progress);

        on_progress(LsInstallProgress {
            stage: LsInstallStage::Probing,
            version: version.clone(),
            downloaded_bytes: 0,
            total_bytes: None,
            percent: None,
            message: "正在检查目标环境…".to_owned(),
        });

        match &target.transport {
            TargetTransport::Local => {
                #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
                {
                    let win_url = windows_installer_url(&version, &exec_id);
                    let win_sha = windows_verified_sha256(&version);
                    Box::pin(self.install_local_windows_installer(
                        &version,
                        &win_url,
                        win_sha,
                        proxy,
                        on_progress.clone(),
                    ))
                    .await?;
                }
                #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
                {
                    let mac_url = macos_arm64_archive_url(&version, &exec_id);
                    let mac_sha = macos_arm64_verified_sha256(&version);
                    Box::pin(self.install_local_macos_archive(
                        &version,
                        &mac_url,
                        mac_sha,
                        proxy,
                        on_progress.clone(),
                    ))
                    .await?;
                }
                #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
                {
                    let mac_url = macos_x64_archive_url(&version, &exec_id);
                    let mac_sha = macos_x64_verified_sha256(&version);
                    Box::pin(self.install_local_macos_archive(
                        &version,
                        &mac_url,
                        mac_sha,
                        proxy,
                        on_progress.clone(),
                    ))
                    .await?;
                }
                #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
                {
                    Box::pin(self.install_local_from_url(
                        &version,
                        &arm64_url,
                        arm64_sha,
                        proxy,
                        on_progress.clone(),
                    ))
                    .await?;
                }
                #[cfg(not(any(
                    all(target_os = "windows", target_arch = "x86_64"),
                    all(target_os = "macos", target_arch = "aarch64"),
                    all(target_os = "macos", target_arch = "x86_64"),
                    all(target_os = "linux", target_arch = "aarch64")
                )))]
                {
                    Box::pin(self.install_local_from_url(
                        &version,
                        &x64_url,
                        expected_sha.as_deref(),
                        proxy,
                        on_progress.clone(),
                    ))
                    .await?;
                }
            }
            TargetTransport::Wsl { distro } => {
                Box::pin(self.install_remote_shell(
                    RemoteShellTarget::Wsl(distro),
                    &version,
                    &x64_url,
                    expected_sha.as_deref(),
                    &arm64_url,
                    arm64_sha,
                    proxy,
                    on_progress.clone(),
                ))
                .await?;
            }
            TargetTransport::Ssh(settings) => {
                Box::pin(self.install_remote_shell(
                    RemoteShellTarget::Ssh(settings),
                    &version,
                    &x64_url,
                    expected_sha.as_deref(),
                    &arm64_url,
                    arm64_sha,
                    proxy,
                    on_progress.clone(),
                ))
                .await?;
            }
        }

        self.unmark_imported(&target.host.alias, &version).await?;
        on_progress(LsInstallProgress {
            stage: LsInstallStage::Done,
            version,
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(100),
            message: "安装完成".to_owned(),
        });
        Box::pin(self.status(target)).await
    }

    #[cfg_attr(
        any(
            all(target_os = "windows", target_arch = "x86_64"),
            all(
                target_os = "macos",
                any(target_arch = "aarch64", target_arch = "x86_64")
            )
        ),
        allow(dead_code)
    )]
    pub(crate) async fn install_local_from_url(
        &self,
        version: &str,
        url: &str,
        expected_sha256: Option<&str>,
        proxy: &ssh::LsProxyConfig,
        on_progress: Arc<dyn Fn(LsInstallProgress) + Send + Sync>,
    ) -> Result<PathBuf> {
        let (platform, supported, reason) =
            normalize_platform(std::env::consts::OS, std::env::consts::ARCH);
        if !supported {
            bail!(
                "{}",
                reason.unwrap_or_else(|| format!("Unsupported local platform: {platform}"))
            );
        }

        let base = self.local_base()?;
        let version_dir = base.join("versions").join(version);
        fs::create_dir_all(&version_dir).await?;
        let tmp_path = version_dir.join(format!("install.{}.tmp", Uuid::new_v4()));
        let final_path = version_dir.join(Self::local_bin_name());

        let result: Result<()> = async {
            let client = apply_ls_proxy_to_client_builder(
                reqwest::Client::builder().connect_timeout(Duration::from_secs(15)),
                proxy,
            )?
            .build()?;
            let mut response = client
                .get(url)
                .send()
                .await
                .context("Downloading language server")?
                .error_for_status()
                .context("Language server download returned an HTTP error")?;

            let total_bytes = response.content_length();
            let mut file = fs::File::create(&tmp_path).await?;
            let mut hasher = Sha256::new();
            let mut downloaded: u64 = 0;
            let mut last_emit = Instant::now() - Duration::from_secs(1);
            let mut last_percent: Option<u8> = None;

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Downloading,
                version: version.to_owned(),
                downloaded_bytes: 0,
                total_bytes,
                percent: calc_percent(0, total_bytes),
                message: "正在下载语言服务器…".to_owned(),
            });

            while let Some(chunk) = response.chunk().await.context("Reading download stream")? {
                file.write_all(&chunk).await?;
                hasher.update(&chunk);
                downloaded = downloaded.saturating_add(chunk.len() as u64);
                let percent = calc_percent(downloaded, total_bytes);
                if last_emit.elapsed() >= Duration::from_millis(120) || percent != last_percent {
                    last_emit = Instant::now();
                    last_percent = percent;
                    on_progress(LsInstallProgress {
                        stage: LsInstallStage::Downloading,
                        version: version.to_owned(),
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent,
                        message: "正在下载语言服务器…".to_owned(),
                    });
                }
            }
            file.flush().await?;
            drop(file);

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Verifying,
                version: version.to_owned(),
                downloaded_bytes: downloaded,
                total_bytes,
                percent: Some(100),
                message: "正在校验文件完整性…".to_owned(),
            });

            let actual_sha = format_hex(&hasher.finalize());
            if let Some(expected) = expected_sha256
                && !actual_sha.eq_ignore_ascii_case(expected)
            {
                bail!("Downloaded language server failed SHA-256 verification.");
            }

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o700)).await?;
            }

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Activating,
                version: version.to_owned(),
                downloaded_bytes: downloaded,
                total_bytes,
                percent: Some(100),
                message: "正在写入版本目录…".to_owned(),
            });

            fs::rename(&tmp_path, &final_path).await?;
            let _ = fs::remove_file(version_dir.join(".source")).await;

            let marker = base.join("installed-version");
            if !fs::try_exists(&marker).await.unwrap_or(false) {
                write_local_marker(&base, version).await?;
            }
            Ok(())
        }
        .await;

        if result.is_err() {
            let _ = fs::remove_file(&tmp_path).await;
        }
        result?;
        Ok(final_path)
    }

    #[cfg_attr(
        not(all(target_os = "windows", target_arch = "x86_64")),
        allow(dead_code)
    )]
    pub(crate) async fn install_local_windows_installer(
        &self,
        version: &str,
        url: &str,
        expected_sha256: Option<&str>,
        proxy: &ssh::LsProxyConfig,
        on_progress: Arc<dyn Fn(LsInstallProgress) + Send + Sync>,
    ) -> Result<PathBuf> {
        let base = self.local_base()?;
        let version_dir = base.join("versions").join(version);
        fs::create_dir_all(&version_dir).await?;
        let installer_tmp = version_dir.join(format!("installer.{}.tmp", Uuid::new_v4()));
        let bin_tmp = version_dir.join(format!("extract.{}.tmp", Uuid::new_v4()));
        let final_path = version_dir.join("language_server.exe");

        let result: Result<()> = async {
            let client = apply_ls_proxy_to_client_builder(
                reqwest::Client::builder().connect_timeout(Duration::from_secs(15)),
                proxy,
            )?
            .build()?;
            let mut response = client
                .get(url)
                .send()
                .await
                .context("Downloading official Windows Antigravity installer")?
                .error_for_status()
                .context("Official Windows installer download returned an HTTP error")?;

            let total_bytes = response.content_length();
            let mut file = fs::File::create(&installer_tmp).await?;
            let mut downloaded: u64 = 0;
            let mut last_emit = Instant::now() - Duration::from_secs(1);
            let mut last_percent: Option<u8> = None;

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Downloading,
                version: version.to_owned(),
                downloaded_bytes: 0,
                total_bytes,
                percent: calc_percent(0, total_bytes),
                message: "正在下载官方 Windows 安装包…".to_owned(),
            });

            while let Some(chunk) = response.chunk().await.context("Reading installer download stream")? {
                file.write_all(&chunk).await?;
                downloaded = downloaded.saturating_add(chunk.len() as u64);
                let percent = calc_percent(downloaded, total_bytes);
                if last_emit.elapsed() >= Duration::from_millis(120) || percent != last_percent {
                    last_emit = Instant::now();
                    last_percent = percent;
                    on_progress(LsInstallProgress {
                        stage: LsInstallStage::Downloading,
                        version: version.to_owned(),
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent,
                        message: "正在下载官方 Windows 安装包…".to_owned(),
                    });
                }
            }
            file.flush().await?;
            drop(file);

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Extracting,
                version: version.to_owned(),
                downloaded_bytes: 0,
                total_bytes: None,
                percent: None,
                message: "正在从官方安装包提取 language_server.exe…".to_owned(),
            });

            let installer_for_task = installer_tmp.clone();
            let bin_for_task = bin_tmp.clone();
            let version_for_task = version.to_owned();
            let progress_for_task = on_progress.clone();
            let (extracted_bytes, actual_sha) = tokio::task::spawn_blocking(move || {
                let mut last_emit = Instant::now() - Duration::from_secs(1);
                let mut last_percent: Option<u8> = None;
                extract_windows_ls_from_installer(
                    &installer_for_task,
                    &bin_for_task,
                    |written, total| {
                        let percent = calc_percent(written, total);
                        if last_emit.elapsed() >= Duration::from_millis(120)
                            || percent != last_percent
                        {
                            last_emit = Instant::now();
                            last_percent = percent;
                            progress_for_task(LsInstallProgress {
                                stage: LsInstallStage::Extracting,
                                version: version_for_task.clone(),
                                downloaded_bytes: written,
                                total_bytes: total,
                                percent,
                                message: "正在从官方安装包提取 language_server.exe…".to_owned(),
                            });
                        }
                    },
                )
            })
            .await
            .context("Windows installer extraction task panicked")??;

            let _ = fs::remove_file(&installer_tmp).await;

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Verifying,
                version: version.to_owned(),
                downloaded_bytes: extracted_bytes,
                total_bytes: Some(extracted_bytes),
                percent: Some(100),
                message: "正在校验提取出的 language_server.exe…".to_owned(),
            });

            if let Some(expected) = expected_sha256
                && !actual_sha.eq_ignore_ascii_case(expected)
            {
                bail!(
                    "Extracted language_server.exe failed SHA-256 verification (expected {expected}, got {actual_sha})."
                );
            }

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Activating,
                version: version.to_owned(),
                downloaded_bytes: extracted_bytes,
                total_bytes: Some(extracted_bytes),
                percent: Some(100),
                message: "正在写入版本目录…".to_owned(),
            });

            if fs::try_exists(&final_path).await.unwrap_or(false) {
                let _ = fs::remove_file(&final_path).await;
            }
            fs::rename(&bin_tmp, &final_path).await?;
            let _ = fs::remove_file(version_dir.join(".source")).await;

            let marker = base.join("installed-version");
            if !fs::try_exists(&marker).await.unwrap_or(false) {
                write_local_marker(&base, version).await?;
            }
            Ok(())
        }
        .await;

        let _ = fs::remove_file(&installer_tmp).await;
        if result.is_err() {
            let _ = fs::remove_file(&bin_tmp).await;
        }
        result?;
        Ok(final_path)
    }

    #[cfg_attr(
        not(all(
            target_os = "macos",
            any(target_arch = "aarch64", target_arch = "x86_64")
        )),
        allow(dead_code)
    )]
    pub(crate) async fn install_local_macos_archive(
        &self,
        version: &str,
        url: &str,
        expected_sha256: Option<&str>,
        proxy: &ssh::LsProxyConfig,
        on_progress: Arc<dyn Fn(LsInstallProgress) + Send + Sync>,
    ) -> Result<PathBuf> {
        let base = self.local_base()?;
        let version_dir = base.join("versions").join(version);
        fs::create_dir_all(&version_dir).await?;
        let archive_tmp = version_dir.join(format!("archive.{}.tmp", Uuid::new_v4()));
        let bin_tmp = version_dir.join(format!("extract.{}.tmp", Uuid::new_v4()));
        let final_path = version_dir.join("language_server");

        let result: Result<()> = async {
            let client = apply_ls_proxy_to_client_builder(
                reqwest::Client::builder().connect_timeout(Duration::from_secs(15)),
                proxy,
            )?
            .build()?;

            match download_macos_ls_single_entry_zip(
                &client,
                url,
                version,
                &archive_tmp,
                &on_progress,
            )
            .await?
            {
                RangeDownloadOutcome::Downloaded => {}
                RangeDownloadOutcome::FallbackFull => {
                    let _ = fs::remove_file(&archive_tmp).await;
                    download_full_macos_archive(&client, url, version, &archive_tmp, &on_progress)
                        .await?;
                }
            }

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Extracting,
                version: version.to_owned(),
                downloaded_bytes: 0,
                total_bytes: None,
                percent: None,
                message: "正在从官方安装包提取 language_server…".to_owned(),
            });

            let archive_for_task = archive_tmp.clone();
            let bin_for_task = bin_tmp.clone();
            let version_for_task = version.to_owned();
            let progress_for_task = on_progress.clone();
            let (extracted_bytes, actual_sha) = tokio::task::spawn_blocking(move || {
                let mut last_emit = Instant::now() - Duration::from_secs(1);
                let mut last_percent: Option<u8> = None;
                extract_macos_ls_from_zip(&archive_for_task, &bin_for_task, |written, total| {
                    let percent = calc_percent(written, total);
                    if last_emit.elapsed() >= Duration::from_millis(120) || percent != last_percent
                    {
                        last_emit = Instant::now();
                        last_percent = percent;
                        progress_for_task(LsInstallProgress {
                            stage: LsInstallStage::Extracting,
                            version: version_for_task.clone(),
                            downloaded_bytes: written,
                            total_bytes: total,
                            percent,
                            message: "正在从官方安装包提取 language_server…".to_owned(),
                        });
                    }
                })
            })
            .await
            .context("macOS archive extraction task panicked")??;

            let _ = fs::remove_file(&archive_tmp).await;

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Verifying,
                version: version.to_owned(),
                downloaded_bytes: extracted_bytes,
                total_bytes: Some(extracted_bytes),
                percent: Some(100),
                message: "正在校验提取出的 language_server…".to_owned(),
            });

            if let Some(expected) = expected_sha256
                && !actual_sha.eq_ignore_ascii_case(expected)
            {
                bail!(
                    "Extracted language_server failed SHA-256 verification (expected {expected}, got {actual_sha})."
                );
            }

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&bin_tmp, std::fs::Permissions::from_mode(0o700)).await?;
            }

            on_progress(LsInstallProgress {
                stage: LsInstallStage::Activating,
                version: version.to_owned(),
                downloaded_bytes: extracted_bytes,
                total_bytes: Some(extracted_bytes),
                percent: Some(100),
                message: "正在写入版本目录…".to_owned(),
            });

            #[cfg(not(unix))]
            if fs::try_exists(&final_path).await.unwrap_or(false) {
                let _ = fs::remove_file(&final_path).await;
            }
            fs::rename(&bin_tmp, &final_path).await?;
            let _ = fs::remove_file(version_dir.join(".source")).await;

            let marker = base.join("installed-version");
            if !fs::try_exists(&marker).await.unwrap_or(false) {
                write_local_marker(&base, version).await?;
            }
            Ok(())
        }
        .await;

        let _ = fs::remove_file(&archive_tmp).await;
        if result.is_err() {
            let _ = fs::remove_file(&bin_tmp).await;
        }
        result?;
        Ok(final_path)
    }

    #[allow(clippy::too_many_arguments)]
    async fn install_remote_shell(
        &self,
        target: RemoteShellTarget<'_>,
        version: &str,
        x64_url: &str,
        x64_sha256: Option<&str>,
        arm64_url: &str,
        arm64_sha256: Option<&str>,
        proxy: &ssh::LsProxyConfig,
        on_progress: Arc<dyn Fn(LsInstallProgress) + Send + Sync>,
    ) -> Result<()> {
        let script = r#"
set -eu
umask 077
os=$(uname -s)
arch=$(uname -m)
[ "$os" = Linux ] || { echo "AGD_ERROR: 当前目标操作系统 ($os) 暂不支持 Linux 语言服务器直连下载。" >&2; exit 1; }
for cmd in curl sha256sum awk wc; do
    command -v "$cmd" >/dev/null || { echo "AGD_ERROR: 目标主机缺少命令 $cmd。" >&2; exit 1; }
done
version="$1"
proxy_via_stdin="${6:-0}"
if [ "$proxy_via_stdin" = 1 ]; then
    IFS= read -r agd_pmode || agd_pmode=
    IFS= read -r agd_purl || agd_purl=
    IFS= read -r agd_pnoproxy || agd_pnoproxy=
    unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy AGY_LLM_GATEWAY_PROXY_URL
    if [ "$agd_pmode" = direct ]; then
        export NO_PROXY='*' no_proxy='*'
    elif [ "$agd_pmode" = custom ] && [ -n "$agd_purl" ]; then
        export HTTP_PROXY="$agd_purl" HTTPS_PROXY="$agd_purl" ALL_PROXY="$agd_purl" \
               http_proxy="$agd_purl" https_proxy="$agd_purl" all_proxy="$agd_purl" \
               NO_PROXY="$agd_pnoproxy" no_proxy="$agd_pnoproxy"
    fi
    unset agd_pmode agd_purl agd_pnoproxy
fi
case "$arch" in
    x86_64|amd64)
        url="$2"
        checksum="$3"
        ;;
    aarch64|arm64)
        url="$4"
        checksum="$5"
        ;;
    *)
        echo "AGD_ERROR: 当前目标架构 ($arch) 暂不支持语言服务器直连下载。" >&2
        exit 1
        ;;
esac
base="$HOME/.antigravity-desktop"
dir="$base/versions/$version"
bin="$dir/language_server"
marker="$base/installed-version"
mkdir -p "$dir"
work=$(mktemp -d "$dir/install.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT HUP INT TERM
hdr="$work/headers"
tmp="$work/language_server"
err="$work/curl.err"
: > "$hdr"
: > "$tmp"
echo 'AGD_STAGE downloading'
curl -fSL --retry 2 --connect-timeout 15 --max-time 600 -D "$hdr" -o "$tmp" "$url" 2>"$err" &
pid=$!
while kill -0 "$pid" 2>/dev/null; do
    total=$(awk 'tolower($0) ~ /^content-length:/{gsub(/\r/,"",$2); v=$2} END{print v+0}' "$hdr" 2>/dev/null || echo 0)
    dl=$(wc -c < "$tmp" 2>/dev/null | tr -d ' ')
    printf 'AGD_PROGRESS %s %s\n' "${dl:-0}" "${total:-0}"
    sleep 0.25
done
if ! wait "$pid"; then
    msg=$(tr '\r\n' ' ' < "$err" | head -c 240)
    echo "AGD_ERROR: 下载语言服务器失败: $msg" >&2
    exit 1
fi
final_dl=$(wc -c < "$tmp" 2>/dev/null | tr -d ' ')
printf 'AGD_PROGRESS %s %s\n' "${final_dl:-0}" "${final_dl:-0}"
echo 'AGD_STAGE verifying'
if [ -n "$checksum" ]; then
    printf '%s  %s\n' "$checksum" "$tmp" | sha256sum --check --status || {
        echo 'AGD_ERROR: 下载的语言服务器 SHA-256 校验失败。' >&2
        exit 1
    }
fi
echo 'AGD_STAGE activating'
chmod 700 "$tmp"
mv -f -- "$tmp" "$bin"
rm -f -- "$dir/.source"
if [ ! -f "$marker" ]; then
    next=$(mktemp "$base/version.XXXXXXXX")
    printf '%s\n' "$version" > "$next"
    mv -f -- "$next" "$marker"
fi
rm -rf -- "$work"
trap - EXIT HUP INT TERM
"#;
        let version_owned = version.to_owned();
        let x64_sha_arg = x64_sha256.unwrap_or("");
        let arm64_sha_arg = arm64_sha256.unwrap_or("");
        let proxy_payload = proxy.stdin_control_payload();
        let proxy_flag = if proxy_payload.is_some() { "1" } else { "0" };
        run_remote_shell_streaming(
            target,
            script,
            &[
                version,
                x64_url,
                x64_sha_arg,
                arm64_url,
                arm64_sha_arg,
                proxy_flag,
            ],
            proxy_payload.as_deref(),
            Duration::from_secs(660),
            move |line| {
                if let Some(rest) = line.strip_prefix("AGD_PROGRESS ") {
                    let mut parts = rest.split_whitespace();
                    let dl = parts
                        .next()
                        .and_then(|v| v.parse::<u64>().ok())
                        .unwrap_or(0);
                    let total = parts
                        .next()
                        .and_then(|v| v.parse::<u64>().ok())
                        .filter(|&v| v > 0);
                    on_progress(LsInstallProgress {
                        stage: LsInstallStage::Downloading,
                        version: version_owned.clone(),
                        downloaded_bytes: dl,
                        total_bytes: total,
                        percent: calc_percent(dl, total),
                        message: "正在目标主机下载语言服务器…".to_owned(),
                    });
                } else if let Some(stage_name) = line.strip_prefix("AGD_STAGE ") {
                    let (stage, message) = match stage_name.trim() {
                        "downloading" => {
                            (LsInstallStage::Downloading, "正在目标主机下载语言服务器…")
                        }
                        "verifying" => (LsInstallStage::Verifying, "正在校验文件完整性…"),
                        "activating" => (LsInstallStage::Activating, "正在写入版本目录…"),
                        _ => return,
                    };
                    on_progress(LsInstallProgress {
                        stage,
                        version: version_owned.clone(),
                        downloaded_bytes: 0,
                        total_bytes: None,
                        percent: None,
                        message: message.to_owned(),
                    });
                }
            },
        )
        .await
    }

    pub async fn import_official(
        &self,
        target: &ResolvedTarget,
        candidate_path: &str,
        version: Option<&str>,
    ) -> Result<LsStatus> {
        let candidate_path = candidate_path.trim();
        if candidate_path.is_empty() || candidate_path.chars().any(char::is_control) {
            bail!("Invalid official language server candidate path.");
        }
        let requested_version = match version.map(str::trim).filter(|s| !s.is_empty()) {
            Some(v) => Some(validate_version(v)?),
            None => None,
        };

        let imported_version =
            match &target.transport {
                TargetTransport::Local => {
                    Box::pin(self.import_official_local(
                        Path::new(candidate_path),
                        requested_version.as_deref(),
                    ))
                    .await?
                }
                TargetTransport::Wsl { distro } => {
                    Box::pin(self.import_official_remote(
                        RemoteShellTarget::Wsl(distro),
                        candidate_path,
                        requested_version.as_deref(),
                    ))
                    .await?
                }
                TargetTransport::Ssh(settings) => {
                    Box::pin(self.import_official_remote(
                        RemoteShellTarget::Ssh(settings),
                        candidate_path,
                        requested_version.as_deref(),
                    ))
                    .await?
                }
            };

        self.mark_imported(&target.host.alias, &imported_version)
            .await?;
        Box::pin(self.status(target)).await
    }

    async fn import_official_local(
        &self,
        candidate_path: &Path,
        requested_version: Option<&str>,
    ) -> Result<String> {
        let meta = fs::metadata(candidate_path)
            .await
            .with_context(|| format!("Cannot read {}", candidate_path.display()))?;
        if !meta.is_file() {
            bail!("Official candidate path is not a file.");
        }
        let hash = sha256_file(candidate_path).await?;
        let version = if let Some(v) = requested_version {
            v.to_owned()
        } else if let Some(matched) = match_verified_sha256(&hash) {
            matched.to_owned()
        } else if let Some(bundle_ver) = detect_official_bundle_version(candidate_path) {
            bundle_ver
        } else {
            format!("imported-{}", &hash[..8.min(hash.len())])
        };

        let base = self.local_base()?;
        let version_dir = base.join("versions").join(&version);
        fs::create_dir_all(&version_dir).await?;
        let tmp_path = version_dir.join(format!("import.{}.tmp", Uuid::new_v4()));
        let final_path = version_dir.join(Self::local_bin_name());

        fs::copy(candidate_path, &tmp_path)
            .await
            .with_context(|| format!("Copying {}", candidate_path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o700)).await?;
        }
        if let Err(err) = fs::rename(&tmp_path, &final_path).await {
            let _ = fs::remove_file(&tmp_path).await;
            return Err(err.into());
        }
        fs::write(version_dir.join(".source"), b"imported\n").await?;

        let marker = base.join("installed-version");
        if !fs::try_exists(&marker).await.unwrap_or(false) {
            write_local_marker(&base, &version).await?;
        }
        Ok(version)
    }

    async fn import_official_remote(
        &self,
        target: RemoteShellTarget<'_>,
        candidate_path: &str,
        requested_version: Option<&str>,
    ) -> Result<String> {
        let script = r#"
set -eu
umask 077
src="$1"
ver="$2"
[ -f "$src" ] || { echo 'AGD_ERROR: 指定的官方语言服务器文件不存在。' >&2; exit 1; }
sha=$(sha256sum "$src" | awk '{print $1}')
if [ -z "$ver" ]; then
    case "$sha" in
        00dfc9f2f7f4573eb7fc4c8f3f4d8e4117e135495e697985fd749a0e3fec3ece|e8d412173eb72233a753079c8967026b17f7e555eb9cb4281db0a1ede785fa83) ver="2.40.0" ;;
        e5c07aebcdc24f2562035dcc90e30fe02be7899a4c2e77e01289af841d8d5630|dc13c681174fb448e73360110d0ebd3b1d4b814e5ec98331ebc43d91c0315a3c) ver="2.40.1" ;;
        fb506c0eb38e581d4e46fe80a8c18f44cf1e74165166ace534e8aeb30400c9bc|163a4ac3feaa13251d9a8a27017bea12ce3ce89e8896eb16efc57b20e99a4d26) ver="2.42.0" ;;
        9f1d7e6c8a4c6b6121e47a24209f28e5756048e998f7d4c9a111006170bb97f7|8da1efd51691f39cd0cdd6c51904fc176861fc2b7a65de89a76882cc8273e6a5) ver="2.43.0" ;;
        *) ver="imported-$(printf '%s' "$sha" | cut -c1-8)" ;;
    esac
fi
base="$HOME/.antigravity-desktop"
dir="$base/versions/$ver"
bin="$dir/language_server"
marker="$base/installed-version"
mkdir -p "$dir"
tmp=$(mktemp "$dir/import.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT HUP INT TERM
cp -- "$src" "$tmp"
chmod 700 "$tmp"
mv -f -- "$tmp" "$bin"
trap - EXIT HUP INT TERM
printf 'imported\n' > "$dir/.source"
if [ ! -f "$marker" ]; then
    next=$(mktemp "$base/version.XXXXXXXX")
    printf '%s\n' "$ver" > "$next"
    mv -f -- "$next" "$marker"
fi
printf 'AGD_IMPORTED: %s\n' "$ver"
"#;
        let ver_arg = requested_version.unwrap_or("");
        let (code, stdout, stderr) = run_remote_shell(
            target,
            script,
            &[candidate_path, ver_arg],
            Duration::from_secs(60),
        )
        .await?;
        if code != 0 {
            let msg = stderr
                .lines()
                .find_map(|l| l.strip_prefix("AGD_ERROR: "))
                .unwrap_or_else(|| stderr.trim());
            bail!(
                "{}",
                if msg.is_empty() {
                    "Failed to import official language server."
                } else {
                    msg
                }
            );
        }
        let imported = stdout
            .lines()
            .find_map(|l| l.strip_prefix("AGD_IMPORTED: "))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("Missing imported version confirmation")?;
        Ok(imported.to_owned())
    }

    pub async fn verify_version_installed(
        &self,
        target: &ResolvedTarget,
        version: &str,
    ) -> Result<()> {
        let version = validate_version(version)?;
        match &target.transport {
            TargetTransport::Local => {
                let base = self.local_base()?;
                let managed = base
                    .join("versions")
                    .join(&version)
                    .join(Self::local_bin_name());
                let legacy = base.join(format!("language_server-{version}"));
                if fs::metadata(&managed).await.is_ok_and(|m| m.is_file())
                    || fs::metadata(&legacy).await.is_ok_and(|m| m.is_file())
                {
                    return Ok(());
                }
                bail!("Language server version {version} is not installed on this target.");
            }
            TargetTransport::Wsl { distro } => {
                verify_remote_installed(RemoteShellTarget::Wsl(distro), &version).await
            }
            TargetTransport::Ssh(settings) => {
                verify_remote_installed(RemoteShellTarget::Ssh(settings), &version).await
            }
        }
    }

    pub async fn activate_marker_only(
        &self,
        target: &ResolvedTarget,
        version: &str,
    ) -> Result<LsStatus> {
        let version = validate_version(version)?;
        self.verify_version_installed(target, &version).await?;
        self.write_active_marker(target, &version).await?;
        self.clear_custom_path_internal(&target.host.alias).await?;
        Box::pin(self.status(target)).await
    }

    pub async fn write_active_marker(&self, target: &ResolvedTarget, version: &str) -> Result<()> {
        let version = validate_version(version)?;
        match &target.transport {
            TargetTransport::Local => {
                let base = self.local_base()?;
                write_local_marker(&base, &version).await
            }
            TargetTransport::Wsl { distro } => {
                write_remote_marker(RemoteShellTarget::Wsl(distro), &version).await
            }
            TargetTransport::Ssh(settings) => {
                write_remote_marker(RemoteShellTarget::Ssh(settings), &version).await
            }
        }
    }

    pub async fn uninstall(
        &self,
        target: &ResolvedTarget,
        version: &str,
        running_version: Option<&str>,
    ) -> Result<LsStatus> {
        let version = validate_version(version)?;
        if running_version == Some(version.as_str()) {
            bail!("Cannot delete the currently running language server version ({version}).");
        }
        match &target.transport {
            TargetTransport::Local => {
                let base = self.local_base()?;
                let active = fs::read_to_string(base.join("installed-version"))
                    .await
                    .ok()
                    .map(|s| s.trim().to_owned());
                if active.as_deref() == Some(version.as_str()) {
                    bail!(
                        "Cannot delete the active language server version ({version}). Switch to another version first."
                    );
                }
                let dir = base.join("versions").join(&version);
                if fs::try_exists(&dir).await.unwrap_or(false) {
                    fs::remove_dir_all(&dir).await?;
                }
                let legacy = base.join(format!("language_server-{version}"));
                if fs::try_exists(&legacy).await.unwrap_or(false) {
                    fs::remove_file(&legacy).await?;
                }
            }
            TargetTransport::Wsl { distro } => {
                Box::pin(uninstall_remote(RemoteShellTarget::Wsl(distro), &version)).await?;
            }
            TargetTransport::Ssh(settings) => {
                Box::pin(uninstall_remote(RemoteShellTarget::Ssh(settings), &version)).await?;
            }
        }
        self.unmark_imported(&target.host.alias, &version).await?;
        Box::pin(self.status(target)).await
    }

    /// Resolve (and if on Linux x86_64 local and nothing installed yet, download) the local LS binary to launch.
    pub async fn resolve_local_launch_binary(
        &self,
        requested_version: Option<&str>,
        custom_path: Option<&str>,
        proxy: &ssh::LsProxyConfig,
    ) -> Result<(PathBuf, String)> {
        if requested_version.is_none_or(|v| v.trim().is_empty())
            && let Some(custom) = custom_path.map(str::trim).filter(|s| !s.is_empty())
        {
            let path = PathBuf::from(custom);
            if !fs::metadata(&path).await.is_ok_and(|m| m.is_file()) {
                bail!("Configured custom language server path does not exist: {custom}");
            }
            return Ok((path, "custom".to_owned()));
        }

        let base = self.local_base()?;
        let marker_path = base.join("installed-version");
        let (version, should_record) =
            match requested_version.map(str::trim).filter(|s| !s.is_empty()) {
                Some(v) => (validate_version(v)?, false),
                None => {
                    if let Ok(active) = fs::read_to_string(&marker_path).await {
                        let active = active.trim();
                        if !active.is_empty() {
                            (validate_version(active)?, false)
                        } else {
                            (latest_verified_version().to_owned(), true)
                        }
                    } else if fs::metadata(base.join("language_server-2.40.0"))
                        .await
                        .is_ok_and(|m| m.is_file())
                    {
                        ("2.40.0".to_owned(), true)
                    } else {
                        (latest_verified_version().to_owned(), true)
                    }
                }
            };

        let managed = base
            .join("versions")
            .join(&version)
            .join(Self::local_bin_name());
        if fs::metadata(&managed).await.is_ok_and(|m| m.is_file()) {
            if should_record {
                write_local_marker(&base, &version).await?;
            }
            return Ok((managed, version));
        }

        let legacy = base.join(format!("language_server-{version}"));
        if fs::metadata(&legacy).await.is_ok_and(|m| m.is_file()) {
            if should_record {
                write_local_marker(&base, &version).await?;
            }
            return Ok((legacy, version));
        }

        // Auto-install on supported local platforms
        if let Some(&(_, exec_id, sha, _)) =
            VERIFIED_RELEASES.iter().find(|&&(v, _, _, _)| v == version)
        {
            #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
            {
                let _ = sha;
                if requested_version.is_some() {
                    let url = windows_installer_url(&version, exec_id);
                    let path = Box::pin(self.install_local_windows_installer(
                        &version,
                        &url,
                        windows_verified_sha256(&version),
                        proxy,
                        Arc::new(|_| {}),
                    ))
                    .await?;
                    if should_record {
                        write_local_marker(&base, &version).await?;
                    }
                    return Ok((path, version));
                }
            }
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            {
                let _ = sha;
                if requested_version.is_some() {
                    let url = macos_arm64_archive_url(&version, exec_id);
                    let path = Box::pin(self.install_local_macos_archive(
                        &version,
                        &url,
                        macos_arm64_verified_sha256(&version),
                        proxy,
                        Arc::new(|_| {}),
                    ))
                    .await?;
                    if should_record {
                        write_local_marker(&base, &version).await?;
                    }
                    return Ok((path, version));
                }
            }
            #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
            {
                let _ = sha;
                if requested_version.is_some() {
                    let url = macos_x64_archive_url(&version, exec_id);
                    let path = Box::pin(self.install_local_macos_archive(
                        &version,
                        &url,
                        macos_x64_verified_sha256(&version),
                        proxy,
                        Arc::new(|_| {}),
                    ))
                    .await?;
                    if should_record {
                        write_local_marker(&base, &version).await?;
                    }
                    return Ok((path, version));
                }
            }
            #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
            {
                let _ = sha;
                let url = linux_arm64_download_url(&version, exec_id);
                let path = Box::pin(self.install_local_from_url(
                    &version,
                    &url,
                    linux_arm64_verified_sha256(&version),
                    proxy,
                    Arc::new(|_| {}),
                ))
                .await?;
                if should_record {
                    write_local_marker(&base, &version).await?;
                }
                return Ok((path, version));
            }
            #[cfg(not(any(
                all(target_os = "windows", target_arch = "x86_64"),
                all(target_os = "macos", target_arch = "aarch64"),
                all(target_os = "macos", target_arch = "x86_64"),
                all(target_os = "linux", target_arch = "aarch64")
            )))]
            {
                let url = linux_download_url(&version, exec_id);
                let path = Box::pin(self.install_local_from_url(
                    &version,
                    &url,
                    Some(sha),
                    proxy,
                    Arc::new(|_| {}),
                ))
                .await?;
                if should_record {
                    write_local_marker(&base, &version).await?;
                }
                return Ok((path, version));
            }
        }

        bail!(
            "Language server version {version} is not installed locally. Open Settings -> Client Management to install, import an official copy, or configure a custom LS path."
        );
    }
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

struct SubFile {
    file: std::fs::File,
    start: u64,
    len: u64,
    pos: u64,
}

impl SubFile {
    fn new(mut file: std::fs::File, start: u64, len: u64) -> std::io::Result<Self> {
        use std::io::Seek as _;
        file.seek(std::io::SeekFrom::Start(start))?;
        Ok(Self {
            file,
            start,
            len,
            pos: 0,
        })
    }
}

impl std::io::Read for SubFile {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.len {
            return Ok(0);
        }
        let remaining = (self.len - self.pos).min(buf.len() as u64) as usize;
        let read = self.file.read(&mut buf[..remaining])?;
        self.pos += read as u64;
        Ok(read)
    }
}

impl std::io::Seek for SubFile {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        let next = match pos {
            std::io::SeekFrom::Start(offset) => offset,
            std::io::SeekFrom::End(offset) => {
                let target = (self.len as i128) + i128::from(offset);
                if target < 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "Seek before start of embedded archive",
                    ));
                }
                target as u64
            }
            std::io::SeekFrom::Current(offset) => {
                let target = (self.pos as i128) + i128::from(offset);
                if target < 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "Seek before start of embedded archive",
                    ));
                }
                target as u64
            }
        };
        self.file
            .seek(std::io::SeekFrom::Start(self.start.saturating_add(next)))?;
        self.pos = next;
        Ok(self.pos)
    }
}

pub fn find_embedded_7z_slice(file: &mut std::fs::File) -> Result<(u64, u64)> {
    use std::io::{Read as _, Seek as _, SeekFrom};

    const MAGIC: [u8; 6] = [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C];
    const CHUNK_SIZE: usize = 256 * 1024;
    const MAX_NEXT_HEADER: u64 = 64 * 1024 * 1024;

    let file_len = file.metadata()?.len();
    if file_len < 32 {
        bail!("Installer file is too small to contain an embedded 7z archive.");
    }

    let mut best: Option<(u64, u64)> = None;
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut offset: u64 = 0;

    while offset < file_len {
        file.seek(SeekFrom::Start(offset))?;
        let read = file.read(&mut buf)?;
        if read < MAGIC.len() {
            break;
        }
        let slice = &buf[..read];
        let mut cursor = 0usize;
        while cursor + MAGIC.len() <= slice.len() {
            let Some(rel) = slice[cursor..]
                .windows(MAGIC.len())
                .position(|w| w == MAGIC)
            else {
                break;
            };
            let hit = cursor + rel;
            let abs_off = offset + hit as u64;
            if abs_off + 32 <= file_len {
                let mut hdr = [0u8; 32];
                file.seek(SeekFrom::Start(abs_off))?;
                if file.read_exact(&mut hdr).is_ok() {
                    let start_crc = u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
                    let next_off = u64::from_le_bytes([
                        hdr[12], hdr[13], hdr[14], hdr[15], hdr[16], hdr[17], hdr[18], hdr[19],
                    ]);
                    let next_sz = u64::from_le_bytes([
                        hdr[20], hdr[21], hdr[22], hdr[23], hdr[24], hdr[25], hdr[26], hdr[27],
                    ]);
                    let next_crc = u32::from_le_bytes([hdr[28], hdr[29], hdr[30], hdr[31]]);

                    if crc32_ieee(&hdr[12..32]) == start_crc
                        && next_sz <= MAX_NEXT_HEADER
                        && let Some(total) = 32u64
                            .checked_add(next_off)
                            .and_then(|v| v.checked_add(next_sz))
                        && abs_off
                            .checked_add(total)
                            .is_some_and(|end| end <= file_len)
                    {
                        let mut next_hdr = vec![0u8; next_sz as usize];
                        let next_abs = abs_off + 32 + next_off;
                        if file.seek(SeekFrom::Start(next_abs)).is_ok()
                            && file.read_exact(&mut next_hdr).is_ok()
                            && crc32_ieee(&next_hdr) == next_crc
                            && best.is_none_or(|(_, best_len)| total > best_len)
                        {
                            best = Some((abs_off, total));
                        }
                    }
                }
            }
            cursor = hit + 1;
        }
        if read < CHUNK_SIZE {
            break;
        }
        offset += (read - (MAGIC.len() - 1)) as u64;
    }

    best.context(
        "Could not locate an embedded uncompressed 7z payload (app-64.7z) inside the Windows installer.",
    )
}

fn windows_ls_archive_match_score(entry_name: &str) -> u8 {
    let normalized = entry_name
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_ascii_lowercase();
    if normalized == "resources/bin/language_server.exe"
        || normalized.ends_with("/resources/bin/language_server.exe")
    {
        2
    } else if normalized == "language_server.exe" || normalized.ends_with("/language_server.exe") {
        1
    } else {
        0
    }
}

pub fn extract_windows_ls_from_installer<F>(
    installer_path: &Path,
    out_path: &Path,
    mut on_progress: F,
) -> Result<(u64, String)>
where
    F: FnMut(u64, Option<u64>),
{
    use std::io::Write as _;

    let mut file = std::fs::File::open(installer_path)
        .with_context(|| format!("Opening installer {}", installer_path.display()))?;
    let (archive_offset, archive_len) = find_embedded_7z_slice(&mut file)?;
    let mut subfile = SubFile::new(file, archive_offset, archive_len)
        .context("Seeking to embedded 7z archive")?;

    let password = sevenz_rust2::Password::empty();
    let archive = sevenz_rust2::Archive::read(&mut subfile, &password)
        .context("Parsing embedded 7z archive from Windows installer")?;

    let mut best_match: Option<(usize, u8)> = None;
    for (idx, entry) in archive.files.iter().enumerate() {
        if entry.is_directory() || !entry.has_stream || entry.size == 0 {
            continue;
        }
        let score = windows_ls_archive_match_score(entry.name());
        if score > 0 && best_match.is_none_or(|(_, prev)| score > prev) {
            best_match = Some((idx, score));
        }
    }
    let (target_index, _) = best_match
        .context("Embedded 7z archive did not contain resources/bin/language_server.exe.")?;
    let target_entry = &archive.files[target_index];
    let expected_size = target_entry.size;
    let target_ptr = target_entry as *const sevenz_rust2::ArchiveEntry;
    let block_index = archive
        .stream_map
        .file_block_index
        .get(target_index)
        .copied()
        .flatten()
        .context("Target language_server.exe entry has no compression block in 7z archive.")?;

    let thread_count = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(1);

    let mut extracted_bytes: u64 = 0;
    let mut sha256_hex: Option<String> = None;
    let mut header_check = [0u8; 2];
    let mut header_filled = 0usize;

    let decoder = sevenz_rust2::BlockDecoder::new(
        thread_count,
        block_index,
        &archive,
        &password,
        &mut subfile,
    );
    let mut buf = vec![0u8; 64 * 1024];

    decoder
        .for_each_entries(&mut |entry, reader| {
            if !std::ptr::eq(entry, target_ptr) {
                loop {
                    let read = reader.read(&mut buf)?;
                    if read == 0 {
                        break;
                    }
                }
                return Ok(true);
            }

            let mut out = std::fs::File::create(out_path).map_err(|e| {
                sevenz_rust2::Error::Other(format!("Creating {}: {e}", out_path.display()).into())
            })?;
            let mut hasher = Sha256::new();
            on_progress(0, Some(expected_size));

            loop {
                let read = reader.read(&mut buf)?;
                if read == 0 {
                    break;
                }
                if header_filled < 2 {
                    let take = (2 - header_filled).min(read);
                    header_check[header_filled..header_filled + take].copy_from_slice(&buf[..take]);
                    header_filled += take;
                }
                out.write_all(&buf[..read])?;
                hasher.update(&buf[..read]);
                extracted_bytes = extracted_bytes.saturating_add(read as u64);
                on_progress(extracted_bytes, Some(expected_size));
            }
            out.flush()?;
            sha256_hex = Some(format_hex(&hasher.finalize()));
            Ok(false)
        })
        .context("Extracting resources/bin/language_server.exe from embedded 7z")?;

    let sha =
        sha256_hex.context("Target language_server.exe was not reached during extraction.")?;
    if extracted_bytes < 1024 || &header_check[..header_filled] != b"MZ" {
        bail!("Extracted language_server.exe is not a valid Windows PE executable.");
    }
    Ok((extracted_bytes, sha))
}

#[cfg_attr(
    not(all(
        target_os = "macos",
        any(target_arch = "aarch64", target_arch = "x86_64")
    )),
    allow(dead_code)
)]
enum RangeDownloadOutcome {
    Downloaded,
    FallbackFull,
}

#[cfg_attr(
    not(all(
        target_os = "macos",
        any(target_arch = "aarch64", target_arch = "x86_64")
    )),
    allow(dead_code)
)]
struct ZipCdTarget {
    crc32: u32,
    compressed_size: u32,
    uncompressed_size: u32,
    local_header_offset: u64,
    raw_cd_record: Vec<u8>,
}

#[cfg_attr(
    not(all(
        target_os = "macos",
        any(target_arch = "aarch64", target_arch = "x86_64")
    )),
    allow(dead_code)
)]
enum CdMatchOutcome {
    Found(ZipCdTarget),
    NeedsFullArchive,
}

fn is_macos_metadata_entry(normalized: &str) -> bool {
    normalized.starts_with("__MACOSX/") || normalized.contains("/__MACOSX/")
}

fn macos_ls_archive_match_score(entry_name: &str) -> u8 {
    let replaced = entry_name.replace('\\', "/");
    let normalized = replaced
        .trim_start_matches("./")
        .trim_start_matches('/');
    if normalized.ends_with('/') || is_macos_metadata_entry(normalized) {
        return 0;
    }
    if normalized == "Antigravity.app/Contents/Resources/bin/language_server"
        || normalized.ends_with("/Contents/Resources/bin/language_server")
    {
        3
    } else if normalized.eq_ignore_ascii_case("resources/bin/language_server")
        || normalized
            .to_ascii_lowercase()
            .ends_with("/resources/bin/language_server")
    {
        2
    } else if normalized == "language_server" || normalized.ends_with("/language_server") {
        1
    } else {
        0
    }
}

fn is_valid_macho_magic(header: &[u8]) -> bool {
    matches!(
        header,
        [0xCF, 0xFA, 0xED, 0xFE]
            | [0xFE, 0xED, 0xFA, 0xCF]
            | [0xCE, 0xFA, 0xED, 0xFE]
            | [0xFE, 0xED, 0xFA, 0xCE]
            | [0xCA, 0xFE, 0xBA, 0xBE]
            | [0xBE, 0xBA, 0xFE, 0xCA]
            | [0xCA, 0xFE, 0xBA, 0xBF]
            | [0xBF, 0xBA, 0xFE, 0xCA]
    )
}

#[cfg_attr(
    not(all(
        target_os = "macos",
        any(target_arch = "aarch64", target_arch = "x86_64")
    )),
    allow(dead_code)
)]
fn parse_zip_eocd(tail: &[u8], total_len: u64) -> Option<(u64, u64)> {
    const MAX_CD_SIZE: u64 = 32 * 1024 * 1024;
    if tail.len() < 22 {
        return None;
    }
    for i in (0..=tail.len() - 22).rev() {
        if &tail[i..i + 4] != b"PK\x05\x06" {
            continue;
        }
        let comment_len = u16::from_le_bytes([tail[i + 20], tail[i + 21]]) as usize;
        if i + 22 + comment_len != tail.len() {
            continue;
        }
        let disk_num = u16::from_le_bytes([tail[i + 4], tail[i + 5]]);
        let cd_disk = u16::from_le_bytes([tail[i + 6], tail[i + 7]]);
        let entries_on_disk = u16::from_le_bytes([tail[i + 8], tail[i + 9]]);
        let total_entries = u16::from_le_bytes([tail[i + 10], tail[i + 11]]);
        let cd_size = u32::from_le_bytes([tail[i + 12], tail[i + 13], tail[i + 14], tail[i + 15]]);
        let cd_offset =
            u32::from_le_bytes([tail[i + 16], tail[i + 17], tail[i + 18], tail[i + 19]]);

        if disk_num != 0
            || cd_disk != 0
            || entries_on_disk == u16::MAX
            || total_entries == u16::MAX
            || cd_size == 0
            || cd_size == u32::MAX
            || cd_offset == u32::MAX
        {
            return None;
        }
        let cd_size_u64 = u64::from(cd_size);
        let cd_offset_u64 = u64::from(cd_offset);
        if cd_size_u64 > MAX_CD_SIZE {
            return None;
        }
        if cd_offset_u64
            .checked_add(cd_size_u64)
            .is_none_or(|end| end > total_len)
        {
            return None;
        }
        return Some((cd_offset_u64, cd_size_u64));
    }
    None
}

#[cfg_attr(
    not(all(
        target_os = "macos",
        any(target_arch = "aarch64", target_arch = "x86_64")
    )),
    allow(dead_code)
)]
fn has_zip64_extra_field(extra: &[u8]) -> bool {
    let mut i = 0usize;
    while i + 4 <= extra.len() {
        let header_id = u16::from_le_bytes([extra[i], extra[i + 1]]);
        let data_size = u16::from_le_bytes([extra[i + 2], extra[i + 3]]) as usize;
        if header_id == 0x0001 {
            return true;
        }
        let Some(next) = i.checked_add(4).and_then(|v| v.checked_add(data_size)) else {
            return true;
        };
        if next > extra.len() {
            return true;
        }
        i = next;
    }
    false
}

#[cfg_attr(
    not(all(
        target_os = "macos",
        any(target_arch = "aarch64", target_arch = "x86_64")
    )),
    allow(dead_code)
)]
fn find_macos_ls_cd_entry(cd: &[u8]) -> Result<CdMatchOutcome> {
    let mut pos = 0usize;
    let mut best: Option<(u8, ZipCdTarget)> = None;

    while pos < cd.len() {
        if pos + 46 > cd.len() || &cd[pos..pos + 4] != b"PK\x01\x02" {
            return Ok(CdMatchOutcome::NeedsFullArchive);
        }
        let version_made_by = u16::from_le_bytes([cd[pos + 4], cd[pos + 5]]);
        let flags = u16::from_le_bytes([cd[pos + 8], cd[pos + 9]]);
        let method = u16::from_le_bytes([cd[pos + 10], cd[pos + 11]]);
        let crc32 = u32::from_le_bytes([cd[pos + 16], cd[pos + 17], cd[pos + 18], cd[pos + 19]]);
        let compressed_size =
            u32::from_le_bytes([cd[pos + 20], cd[pos + 21], cd[pos + 22], cd[pos + 23]]);
        let uncompressed_size =
            u32::from_le_bytes([cd[pos + 24], cd[pos + 25], cd[pos + 26], cd[pos + 27]]);
        let name_len = u16::from_le_bytes([cd[pos + 28], cd[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([cd[pos + 30], cd[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([cd[pos + 32], cd[pos + 33]]) as usize;
        let disk_start = u16::from_le_bytes([cd[pos + 34], cd[pos + 35]]);
        let ext_attrs =
            u32::from_le_bytes([cd[pos + 38], cd[pos + 39], cd[pos + 40], cd[pos + 41]]);
        let local_off =
            u32::from_le_bytes([cd[pos + 42], cd[pos + 43], cd[pos + 44], cd[pos + 45]]);

        let Some(record_end) = pos
            .checked_add(46)
            .and_then(|v| v.checked_add(name_len))
            .and_then(|v| v.checked_add(extra_len))
            .and_then(|v| v.checked_add(comment_len))
        else {
            return Ok(CdMatchOutcome::NeedsFullArchive);
        };
        if record_end > cd.len() {
            return Ok(CdMatchOutcome::NeedsFullArchive);
        }

        let is_unix_symlink =
            (version_made_by >> 8) == 3 && ((ext_attrs >> 16) & 0o170000) == 0o120000;
        let name = String::from_utf8_lossy(&cd[pos + 46..pos + 46 + name_len]);
        let score = if is_unix_symlink {
            0
        } else {
            macos_ls_archive_match_score(&name)
        };
        if score > 0 {
            let extra_slice = &cd[pos + 46 + name_len..pos + 46 + name_len + extra_len];
            if disk_start != 0
                || (flags & 0x0001) != 0
                || compressed_size == u32::MAX
                || uncompressed_size == u32::MAX
                || local_off == u32::MAX
                || has_zip64_extra_field(extra_slice)
                || !matches!(method, 0 | 8)
            {
                return Ok(CdMatchOutcome::NeedsFullArchive);
            }
            if compressed_size > 0
                && uncompressed_size > 0
                && best.as_ref().is_none_or(|(prev, _)| score > *prev)
            {
                best = Some((
                    score,
                    ZipCdTarget {
                        crc32,
                        compressed_size,
                        uncompressed_size,
                        local_header_offset: u64::from(local_off),
                        raw_cd_record: cd[pos..record_end].to_vec(),
                    },
                ));
            }
        }
        pos = record_end;
    }

    match best {
        Some((_, target)) => Ok(CdMatchOutcome::Found(target)),
        None => bail!(
            "Official macOS archive did not contain Antigravity.app/Contents/Resources/bin/language_server."
        ),
    }
}

#[cfg_attr(
    not(all(
        target_os = "macos",
        any(target_arch = "aarch64", target_arch = "x86_64")
    )),
    allow(dead_code)
)]
async fn download_macos_ls_single_entry_zip(
    client: &reqwest::Client,
    url: &str,
    version: &str,
    out_zip_path: &Path,
    on_progress: &Arc<dyn Fn(LsInstallProgress) + Send + Sync>,
) -> Result<RangeDownloadOutcome> {
    let head_resp = client
        .head(url)
        .send()
        .await
        .context("Probing official macOS Antigravity archive")?;
    if matches!(
        head_resp.status(),
        reqwest::StatusCode::METHOD_NOT_ALLOWED | reqwest::StatusCode::NOT_IMPLEMENTED
    ) {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }
    let head_resp = head_resp
        .error_for_status()
        .context("Official macOS archive probe returned an HTTP error")?;

    if head_resp
        .headers()
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("none"))
    {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }
    let Some(total_len) = head_resp
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&n| n >= 22)
    else {
        return Ok(RangeDownloadOutcome::FallbackFull);
    };
    let resolved_url = head_resp.url().clone();

    let tail_size = total_len.min(65_557);
    let tail_start = total_len - tail_size;
    let tail_resp = client
        .get(resolved_url.clone())
        .header(
            reqwest::header::RANGE,
            format!("bytes={tail_start}-{}", total_len - 1),
        )
        .send()
        .await
        .context("Fetching macOS archive directory tail")?;
    if matches!(
        tail_resp.status(),
        reqwest::StatusCode::OK | reqwest::StatusCode::RANGE_NOT_SATISFIABLE
    ) {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }
    let tail_resp = tail_resp
        .error_for_status()
        .context("macOS archive tail request returned an HTTP error")?;
    if tail_resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }
    let tail_bytes = tail_resp
        .bytes()
        .await
        .context("Reading macOS archive tail bytes")?;
    if tail_bytes.len() as u64 != tail_size {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }
    let Some((cd_offset, cd_size)) = parse_zip_eocd(&tail_bytes, total_len) else {
        return Ok(RangeDownloadOutcome::FallbackFull);
    };

    let cd_resp = client
        .get(resolved_url.clone())
        .header(
            reqwest::header::RANGE,
            format!("bytes={cd_offset}-{}", cd_offset + cd_size - 1),
        )
        .send()
        .await
        .context("Fetching macOS archive central directory")?;
    if cd_resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }
    let cd_bytes = cd_resp
        .bytes()
        .await
        .context("Reading macOS archive central directory bytes")?;
    if cd_bytes.len() as u64 != cd_size {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }

    let target = match find_macos_ls_cd_entry(&cd_bytes)? {
        CdMatchOutcome::Found(target) => target,
        CdMatchOutcome::NeedsFullArchive => return Ok(RangeDownloadOutcome::FallbackFull),
    };

    let local_off = target.local_header_offset;
    let Some(local_hdr_end) = local_off.checked_add(29) else {
        return Ok(RangeDownloadOutcome::FallbackFull);
    };
    if local_hdr_end >= cd_offset {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }
    let lh_resp = client
        .get(resolved_url.clone())
        .header(
            reqwest::header::RANGE,
            format!("bytes={local_off}-{local_hdr_end}"),
        )
        .send()
        .await
        .context("Fetching macOS language_server ZIP local header")?;
    if lh_resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }
    let lh_bytes = lh_resp
        .bytes()
        .await
        .context("Reading macOS language_server ZIP local header")?;
    if lh_bytes.len() != 30 || &lh_bytes[0..4] != b"PK\x03\x04" {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }

    let local_name_len = u64::from(u16::from_le_bytes([lh_bytes[26], lh_bytes[27]]));
    let local_extra_len = u64::from(u16::from_le_bytes([lh_bytes[28], lh_bytes[29]]));
    let Some(payload_len) = local_name_len
        .checked_add(local_extra_len)
        .and_then(|v| v.checked_add(u64::from(target.compressed_size)))
    else {
        return Ok(RangeDownloadOutcome::FallbackFull);
    };
    let Some(entry_total_len) = 30u64.checked_add(payload_len) else {
        return Ok(RangeDownloadOutcome::FallbackFull);
    };
    if entry_total_len > u64::from(u32::MAX)
        || local_off
            .checked_add(entry_total_len)
            .is_none_or(|end| end > cd_offset)
    {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }

    let payload_start = local_off + 30;
    let payload_end = local_off + entry_total_len - 1;
    let mut payload_resp = client
        .get(resolved_url)
        .header(
            reqwest::header::RANGE,
            format!("bytes={payload_start}-{payload_end}"),
        )
        .send()
        .await
        .context("Downloading official macOS language_server component")?;
    if payload_resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Ok(RangeDownloadOutcome::FallbackFull);
    }

    let mut local_hdr = [0u8; 30];
    local_hdr.copy_from_slice(&lh_bytes);
    let patched_lh_flags = u16::from_le_bytes([local_hdr[6], local_hdr[7]]) & !0x0008;
    local_hdr[6..8].copy_from_slice(&patched_lh_flags.to_le_bytes());
    local_hdr[14..18].copy_from_slice(&target.crc32.to_le_bytes());
    local_hdr[18..22].copy_from_slice(&target.compressed_size.to_le_bytes());
    local_hdr[22..26].copy_from_slice(&target.uncompressed_size.to_le_bytes());

    let mut file = fs::File::create(out_zip_path).await?;
    file.write_all(&local_hdr).await?;

    let mut payload_written: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut last_percent: Option<u8> = None;

    on_progress(LsInstallProgress {
        stage: LsInstallStage::Downloading,
        version: version.to_owned(),
        downloaded_bytes: 30,
        total_bytes: Some(entry_total_len),
        percent: calc_percent(30, Some(entry_total_len)),
        message: "正在按需下载官方 macOS 语言服务器组件…".to_owned(),
    });

    while let Some(chunk) = payload_resp
        .chunk()
        .await
        .context("Reading macOS language_server download stream")?
    {
        file.write_all(&chunk).await?;
        payload_written = payload_written.saturating_add(chunk.len() as u64);
        let downloaded = 30u64.saturating_add(payload_written);
        let percent = calc_percent(downloaded, Some(entry_total_len));
        if last_emit.elapsed() >= Duration::from_millis(120) || percent != last_percent {
            last_emit = Instant::now();
            last_percent = percent;
            on_progress(LsInstallProgress {
                stage: LsInstallStage::Downloading,
                version: version.to_owned(),
                downloaded_bytes: downloaded,
                total_bytes: Some(entry_total_len),
                percent,
                message: "正在按需下载官方 macOS 语言服务器组件…".to_owned(),
            });
        }
    }

    if payload_written != payload_len {
        bail!(
            "macOS language_server component download size mismatch (expected {payload_len} bytes, got {payload_written})."
        );
    }

    let mut patched_cd = target.raw_cd_record;
    let patched_cd_flags = u16::from_le_bytes([patched_cd[8], patched_cd[9]]) & !0x0008;
    patched_cd[8..10].copy_from_slice(&patched_cd_flags.to_le_bytes());
    patched_cd[34..36].copy_from_slice(&0u16.to_le_bytes());
    patched_cd[42..46].copy_from_slice(&0u32.to_le_bytes());

    let cd_len_u32 = u32::try_from(patched_cd.len())
        .context("Synthesized macOS central directory exceeds ZIP32 limit")?;
    let mut eocd = [0u8; 22];
    eocd[0..4].copy_from_slice(b"PK\x05\x06");
    eocd[8..10].copy_from_slice(&1u16.to_le_bytes());
    eocd[10..12].copy_from_slice(&1u16.to_le_bytes());
    eocd[12..16].copy_from_slice(&cd_len_u32.to_le_bytes());
    eocd[16..20].copy_from_slice(&(entry_total_len as u32).to_le_bytes());

    file.write_all(&patched_cd).await?;
    file.write_all(&eocd).await?;
    file.flush().await?;
    drop(file);

    Ok(RangeDownloadOutcome::Downloaded)
}

#[cfg_attr(
    not(all(
        target_os = "macos",
        any(target_arch = "aarch64", target_arch = "x86_64")
    )),
    allow(dead_code)
)]
async fn download_full_macos_archive(
    client: &reqwest::Client,
    url: &str,
    version: &str,
    out_zip_path: &Path,
    on_progress: &Arc<dyn Fn(LsInstallProgress) + Send + Sync>,
) -> Result<()> {
    let mut response = client
        .get(url)
        .send()
        .await
        .context("Downloading official macOS Antigravity archive")?
        .error_for_status()
        .context("Official macOS archive download returned an HTTP error")?;

    let total_bytes = response.content_length();
    let mut file = fs::File::create(out_zip_path).await?;
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut last_percent: Option<u8> = None;

    on_progress(LsInstallProgress {
        stage: LsInstallStage::Downloading,
        version: version.to_owned(),
        downloaded_bytes: 0,
        total_bytes,
        percent: calc_percent(0, total_bytes),
        message: "正在下载官方 macOS 安装包…".to_owned(),
    });

    while let Some(chunk) = response
        .chunk()
        .await
        .context("Reading macOS archive download stream")?
    {
        file.write_all(&chunk).await?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        let percent = calc_percent(downloaded, total_bytes);
        if last_emit.elapsed() >= Duration::from_millis(120) || percent != last_percent {
            last_emit = Instant::now();
            last_percent = percent;
            on_progress(LsInstallProgress {
                stage: LsInstallStage::Downloading,
                version: version.to_owned(),
                downloaded_bytes: downloaded,
                total_bytes,
                percent,
                message: "正在下载官方 macOS 安装包…".to_owned(),
            });
        }
    }
    file.flush().await?;
    drop(file);
    Ok(())
}

pub fn extract_macos_ls_from_zip<F>(
    archive_path: &Path,
    out_path: &Path,
    mut on_progress: F,
) -> Result<(u64, String)>
where
    F: FnMut(u64, Option<u64>),
{
    use std::io::{Read as _, Write as _};

    let file = std::fs::File::open(archive_path)
        .with_context(|| format!("Opening macOS archive {}", archive_path.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .with_context(|| format!("Parsing macOS ZIP archive {}", archive_path.display()))?;

    let mut best_match: Option<(usize, u8)> = None;
    for idx in 0..archive.len() {
        let entry = archive.by_index(idx)?;
        if entry.is_dir() || entry.is_symlink() || entry.size() == 0 {
            continue;
        }
        let Ok(name) = entry.name() else {
            continue;
        };
        let score = macos_ls_archive_match_score(&name);
        if score > 0 && best_match.is_none_or(|(_, prev)| score > prev) {
            best_match = Some((idx, score));
        }
    }

    let (target_index, _) = best_match.context(
        "macOS archive did not contain Antigravity.app/Contents/Resources/bin/language_server.",
    )?;
    let mut target_entry = archive.by_index(target_index)?;
    let expected_size = target_entry.size();

    let mut out = std::fs::File::create(out_path)
        .with_context(|| format!("Creating {}", out_path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut extracted_bytes: u64 = 0;
    let mut header_check = [0u8; 4];
    let mut header_filled = 0usize;

    on_progress(0, Some(expected_size));
    loop {
        let read = target_entry
            .read(&mut buf)
            .context("Extracting language_server from macOS ZIP archive")?;
        if read == 0 {
            break;
        }
        if header_filled < 4 {
            let take = (4 - header_filled).min(read);
            header_check[header_filled..header_filled + take].copy_from_slice(&buf[..take]);
            header_filled += take;
        }
        out.write_all(&buf[..read])?;
        hasher.update(&buf[..read]);
        extracted_bytes = extracted_bytes.saturating_add(read as u64);
        on_progress(extracted_bytes, Some(expected_size));
    }
    out.flush()?;

    if extracted_bytes < 1024
        || header_filled < 4
        || !is_valid_macho_magic(&header_check[..header_filled])
    {
        bail!("Extracted language_server is not a valid macOS Mach-O executable.");
    }
    Ok((extracted_bytes, format_hex(&hasher.finalize())))
}

fn detect_official_bundle_version(bin_path: &Path) -> Option<String> {
    let resources_dir = bin_path.parent()?.parent()?;
    let candidates = [
        resources_dir.join("app").join("package.json"),
        resources_dir.join("app").join("product.json"),
        resources_dir.join("package.json"),
    ];
    for file in candidates {
        let Ok(meta) = std::fs::metadata(&file) else {
            continue;
        };
        if !meta.is_file() || meta.len() > 256 * 1024 {
            continue;
        }
        let Ok(bytes) = std::fs::read(&file) else {
            continue;
        };
        let Ok(json) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        for key in ["antigravityVersion", "ideVersion", "version"] {
            if let Some(raw) = json.get(key).and_then(Value::as_str)
                && let Ok(ver) = validate_version(raw)
                && ver.chars().next().is_some_and(|c| c.is_ascii_digit())
            {
                return Some(ver);
            }
        }
    }
    None
}

async fn write_local_marker(base: &Path, version: &str) -> Result<()> {
    fs::create_dir_all(base).await?;
    let marker = base.join("installed-version");
    let tmp = base.join(format!("version.{}.tmp", Uuid::new_v4()));
    fs::write(&tmp, format!("{version}\n")).await?;
    if let Err(err) = fs::rename(&tmp, &marker).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err.into());
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn collect_named_files(
    dir: &Path,
    target_name: &str,
    max_depth: usize,
    out: &mut impl FnMut(PathBuf),
) {
    if max_depth == 0 || !dir.is_dir() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_file() {
            if entry.file_name() == target_name {
                out(path);
            }
        } else if ft.is_dir() {
            collect_named_files(&path, target_name, max_depth - 1, out);
        }
    }
}

fn parse_remote_probe_output(host: &str, stdout: &str, host_cfg: &HostLsConfig) -> LsStatus {
    let mut raw_os = "unknown".to_owned();
    let mut raw_arch = "unknown".to_owned();
    let mut marker_version: Option<String> = None;
    let mut installed = Vec::new();
    let mut seen_versions = HashSet::new();
    let mut legacy_rows: Vec<(String, String, u64)> = Vec::new();
    let mut custom_size: u64 = 0;
    let mut official_candidates = Vec::new();

    for line in stdout.lines() {
        let parts: Vec<&str> = line.split('\t').collect();
        match parts.as_slice() {
            ["PLATFORM", os, arch] => {
                raw_os = (*os).to_owned();
                raw_arch = (*arch).to_owned();
            }
            ["ACTIVE", ver] if !ver.trim().is_empty() => {
                marker_version = Some(ver.trim().to_owned());
            }
            ["INSTALLED", ver, path, size, src] => {
                let ver = (*ver).to_owned();
                let is_imported =
                    *src == "imported" || host_cfg.imported_versions.iter().any(|v| v == &ver);
                seen_versions.insert(ver.clone());
                installed.push(InstalledLsVersion {
                    active: false,
                    version: ver,
                    path: (*path).to_owned(),
                    size_bytes: size.parse().unwrap_or(0),
                    source: if is_imported {
                        InstalledLsSource::Imported
                    } else {
                        InstalledLsSource::Managed
                    },
                });
            }
            ["LEGACY", ver, path, size] => {
                legacy_rows.push((
                    (*ver).to_owned(),
                    (*path).to_owned(),
                    size.parse().unwrap_or(0),
                ));
            }
            ["CUSTOM", size] => {
                custom_size = size.parse().unwrap_or(0);
            }
            ["CANDIDATE", label, path, size, sha] => {
                let matched_version = match_verified_sha256(sha).map(str::to_owned);
                let sha_trimmed = sha.trim();
                let imported_fallback = (!sha_trimmed.is_empty())
                    .then(|| format!("imported-{}", &sha_trimmed[..8.min(sha_trimmed.len())]));
                let already_imported = matched_version
                    .as_deref()
                    .is_some_and(|v| seen_versions.contains(v))
                    || imported_fallback
                        .as_deref()
                        .is_some_and(|v| seen_versions.contains(v));
                official_candidates.push(OfficialLsCandidate {
                    path: (*path).to_owned(),
                    label: (*label).to_owned(),
                    matched_version,
                    size_bytes: size.parse().unwrap_or(0),
                    already_imported,
                });
            }
            _ => {}
        }
    }

    for (ver, path, size_bytes) in legacy_rows {
        if seen_versions.insert(ver.clone()) {
            installed.push(InstalledLsVersion {
                active: false,
                version: ver,
                path,
                size_bytes,
                source: InstalledLsSource::Managed,
            });
        }
    }

    for item in &mut installed {
        item.active = host_cfg.custom_path.is_none()
            && marker_version.as_deref() == Some(item.version.as_str());
    }

    installed.sort_by(|a, b| {
        let ta = parse_version_tuple(&a.version);
        let tb = parse_version_tuple(&b.version);
        tb.cmp(&ta).then_with(|| b.version.cmp(&a.version))
    });

    let active_version = if let Some(custom) = &host_cfg.custom_path {
        installed.insert(
            0,
            InstalledLsVersion {
                version: "custom".to_owned(),
                path: custom.clone(),
                size_bytes: custom_size,
                active: true,
                source: InstalledLsSource::Custom,
            },
        );
        Some("custom".to_owned())
    } else {
        marker_version
    };

    let (platform, supported, unsupported_reason) = normalize_remote_platform(&raw_os, &raw_arch);

    LsStatus {
        host: host.to_owned(),
        platform,
        supported,
        unsupported_reason,
        active_version,
        custom_path: host_cfg.custom_path.clone(),
        installed,
        official_candidates,
        verified_releases: verified_releases(),
    }
}

#[derive(Clone, Copy)]
enum RemoteShellTarget<'a> {
    Wsl(&'a str),
    Ssh(&'a ssh::SshSettings),
}

fn build_sh_command(script: &str, args: &[&str]) -> String {
    let mut parts = Vec::with_capacity(4 + args.len());
    parts.push("sh");
    parts.push("-c");
    parts.push(script);
    parts.push("antigravity-ls");
    parts.extend_from_slice(args);
    shell_words::join(parts)
}

async fn run_remote_shell(
    target: RemoteShellTarget<'_>,
    script: &str,
    args: &[&str],
    limit: Duration,
) -> Result<(u32, String, String)> {
    match target {
        RemoteShellTarget::Wsl(distro) => {
            let mut cmd = hidden_command("wsl.exe");
            cmd.args(["-d", distro, "--exec", "sh", "-c", script, "antigravity-ls"])
                .args(args)
                .kill_on_drop(true);
            let output = timeout(limit, cmd.output())
                .await
                .context("Timed out running command in WSL")?
                .context("Launching wsl.exe")?;
            Ok((
                output.status.code().unwrap_or(1) as u32,
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
            ))
        }
        RemoteShellTarget::Ssh(settings) => {
            let cmd = build_sh_command(script, args);
            ssh::exec_output_pooled(settings, &cmd, limit).await
        }
    }
}

async fn run_remote_shell_streaming(
    target: RemoteShellTarget<'_>,
    script: &str,
    args: &[&str],
    stdin_payload: Option<&[u8]>,
    limit: Duration,
    on_stdout_line: impl Fn(&str) + Send + 'static,
) -> Result<()> {
    match target {
        RemoteShellTarget::Wsl(distro) => {
            let mut cmd = hidden_command("wsl.exe");
            cmd.args(["-d", distro, "--exec", "sh", "-c", script, "antigravity-ls"])
                .args(args)
                .stdin(if stdin_payload.is_some() {
                    Stdio::piped()
                } else {
                    Stdio::null()
                })
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            let mut child = cmd.spawn().context("Launching wsl.exe")?;
            if let Some(payload) = stdin_payload
                && let Some(mut stdin) = child.stdin.take()
            {
                let _ = stdin.write_all(payload).await;
                let _ = stdin.flush().await;
                drop(stdin);
            }
            let stdout = child.stdout.take().context("Missing WSL stdout")?;
            let stderr = child.stderr.take().context("Missing WSL stderr")?;
            let stdout_task = tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    on_stdout_line(&line);
                }
            });
            let stderr_task = tokio::spawn(async move {
                let mut err_buf = String::new();
                let mut reader = BufReader::new(stderr);
                let _ = reader.read_to_string(&mut err_buf).await;
                err_buf
            });
            let status = timeout(limit, child.wait())
                .await
                .context("Timed out installing language server in WSL")??;
            let _ = stdout_task.await;
            let stderr_text = stderr_task.await.unwrap_or_default();
            if !status.success() {
                let msg = stderr_text
                    .lines()
                    .find_map(|l| l.strip_prefix("AGD_ERROR: "))
                    .unwrap_or_else(|| stderr_text.trim());
                bail!(
                    "{}",
                    if msg.is_empty() {
                        "Failed to install language server in WSL."
                    } else {
                        msg
                    }
                );
            }
            Ok(())
        }
        RemoteShellTarget::Ssh(settings) => {
            let mut pooled = ssh::open_pooled_session(settings).await?;
            let cmd = build_sh_command(script, args);
            let run_result = timeout(limit, async {
                let channel = &mut pooled.channel;
                channel.exec(true, cmd).await?;
                if let Some(payload) = stdin_payload {
                    let _ = channel.data(payload).await;
                    let _ = channel.eof().await;
                }
                let mut stdout_buf = Vec::new();
                let mut stderr_buf = Vec::new();
                let mut exit_code: Option<u32> = None;
                while let Some(event) = channel.wait().await {
                    match event {
                        ChannelMsg::Data { data } => {
                            for &byte in &data[..] {
                                if byte == b'\n' {
                                    let line = String::from_utf8_lossy(&stdout_buf);
                                    on_stdout_line(line.trim());
                                    stdout_buf.clear();
                                } else if stdout_buf.len() < 8192 {
                                    stdout_buf.push(byte);
                                }
                            }
                        }
                        ChannelMsg::ExtendedData { data, .. } if stderr_buf.len() < 8192 => {
                            stderr_buf.extend_from_slice(
                                &data[..data.len().min(8192 - stderr_buf.len())],
                            );
                        }
                        ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                        ChannelMsg::Close | ChannelMsg::Failure => break,
                        _ => {}
                    }
                }
                if !stdout_buf.is_empty() {
                    let line = String::from_utf8_lossy(&stdout_buf);
                    on_stdout_line(line.trim());
                }
                if exit_code == Some(0) {
                    Ok(())
                } else {
                    let stderr_text = String::from_utf8_lossy(&stderr_buf);
                    let msg = stderr_text
                        .lines()
                        .find_map(|l| l.strip_prefix("AGD_ERROR: "))
                        .unwrap_or_else(|| stderr_text.trim());
                    bail!(
                        "{}",
                        if msg.is_empty() {
                            "Failed to install language server on remote host."
                        } else {
                            msg
                        }
                    );
                }
            })
            .await;
            run_result.context("Timed out installing language server on SSH host")?
        }
    }
}

async fn verify_remote_installed(target: RemoteShellTarget<'_>, version: &str) -> Result<()> {
    let script = r#"
base="$HOME/.antigravity-desktop"
ver="$1"
[ -f "$base/versions/$ver/language_server" ] || [ -f "$base/language_server-$ver" ]
"#;
    let (code, _, _) =
        run_remote_shell(target, script, &[version], Duration::from_secs(20)).await?;
    if code != 0 {
        bail!("Language server version {version} is not installed on this target.");
    }
    Ok(())
}

async fn write_remote_marker(target: RemoteShellTarget<'_>, version: &str) -> Result<()> {
    let script = r#"
set -eu
base="$HOME/.antigravity-desktop"
ver="$1"
mkdir -p "$base"
next=$(mktemp "$base/version.XXXXXXXX")
printf '%s\n' "$ver" > "$next"
mv -f -- "$next" "$base/installed-version"
"#;
    let (code, _, stderr) =
        run_remote_shell(target, script, &[version], Duration::from_secs(20)).await?;
    if code != 0 {
        bail!(
            "Could not update installed-version marker: {}",
            stderr.trim()
        );
    }
    Ok(())
}

async fn uninstall_remote(target: RemoteShellTarget<'_>, version: &str) -> Result<()> {
    let script = r#"
set -eu
base="$HOME/.antigravity-desktop"
ver="$1"
if [ -f "$base/installed-version" ]; then
    active=$(tr -d '\r\n' < "$base/installed-version")
    if [ "$active" = "$ver" ]; then
        echo "AGD_ERROR: Cannot delete the active language server version ($ver)." >&2
        exit 1
    fi
fi
rm -rf -- "$base/versions/$ver"
rm -f -- "$base/language_server-$ver"
"#;
    let (code, _, stderr) =
        run_remote_shell(target, script, &[version], Duration::from_secs(20)).await?;
    if code != 0 {
        let msg = stderr
            .lines()
            .find_map(|l| l.strip_prefix("AGD_ERROR: "))
            .unwrap_or_else(|| stderr.trim());
        bail!(
            "{}",
            if msg.is_empty() {
                "Failed to uninstall language server version."
            } else {
                msg
            }
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn merges_official_releases_preserving_verified_entries() {
        let payload = json!({
            "releases": [
                { "version": "2.43.0", "executionId": "9999999" },
                { "version": "2.44.0", "executionId": "111122223333" },
                { "version": "2.41.0", "execution_id": "444455556666" },
                { "version": "../evil", "executionId": "123" }
            ]
        });
        let merged = merge_official_releases(&payload);
        assert_eq!(merged.len(), 6);
        assert_eq!(merged[0].version, "2.44.0");
        assert!(!merged[0].verified);
        assert!(!merged[0].recommended);
        assert_eq!(merged[0].sha256, None);

        let v2430 = merged.iter().find(|r| r.version == "2.43.0").unwrap();
        assert!(v2430.verified);
        assert!(v2430.recommended);
        assert_eq!(v2430.execution_id, "5263520628080640");
        assert!(v2430.sha256.is_some());

        let v2420 = merged.iter().find(|r| r.version == "2.42.0").unwrap();
        assert!(v2420.verified);
        assert!(!v2420.recommended);
        assert_eq!(v2420.execution_id, "6194469217894400");
        assert!(v2420.sha256.is_some());

        let v2401 = merged.iter().find(|r| r.version == "2.40.1").unwrap();
        assert!(v2401.verified);
        assert!(!v2401.recommended);
        assert_eq!(v2401.execution_id, "4785096906113024");
        assert!(v2401.sha256.is_some());

        let v2400 = merged.iter().find(|r| r.version == "2.40.0").unwrap();
        assert!(v2400.verified);
        assert!(!v2400.recommended);
    }

    #[test]
    fn parses_remote_probe_output_with_candidates_and_custom_path() {
        let stdout = "\
PLATFORM\tLinux\tx86_64\n\
ACTIVE\t2.40.1\n\
INSTALLED\t2.40.1\t/home/u/.antigravity-desktop/versions/2.40.1/language_server\t123456\tmanaged\n\
INSTALLED\t2.40.0\t/home/u/.antigravity-desktop/versions/2.40.0/language_server\t120000\timported\n\
LEGACY\t2.39.0\t/home/u/.antigravity-desktop/language_server-2.39.0\t110000\n\
CANDIDATE\tAntigravity Hub Server\t/home/u/.antigravity-hub-server/bin/language_server\t123456\te5c07aebcdc24f2562035dcc90e30fe02be7899a4c2e77e01289af841d8d5630\n";

        let status = parse_remote_probe_output("dev", stdout, &HostLsConfig::default());
        assert_eq!(status.platform, "linux/x86_64");
        assert!(status.supported);
        assert_eq!(status.active_version.as_deref(), Some("2.40.1"));
        assert_eq!(status.installed.len(), 3);
        assert_eq!(status.installed[0].version, "2.40.1");
        assert!(status.installed[0].active);
        assert_eq!(status.installed[0].source, InstalledLsSource::Managed);
        assert_eq!(status.installed[1].version, "2.40.0");
        assert_eq!(status.installed[1].source, InstalledLsSource::Imported);
        assert_eq!(status.official_candidates.len(), 1);
        assert_eq!(
            status.official_candidates[0].matched_version.as_deref(),
            Some("2.40.1")
        );
        assert!(status.official_candidates[0].already_imported);
    }

    #[test]
    fn detects_official_bundle_version_from_sibling_app_metadata() {
        let root = std::env::temp_dir().join(format!("agd-bundle-ver-{}", Uuid::new_v4()));
        let bin = root
            .join("resources")
            .join("bin")
            .join("language_server.exe");
        let app_dir = root.join("resources").join("app");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&app_dir).unwrap();
        std::fs::write(&bin, b"fake").unwrap();
        std::fs::write(app_dir.join("package.json"), r#"{"version":"2.41.0"}"#).unwrap();

        assert_eq!(
            detect_official_bundle_version(&bin).as_deref(),
            Some("2.41.0")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn version_comparison_only_offers_update_for_older_versions() {
        assert!(is_older_than_latest("2.40.0"));
        assert!(is_older_than_latest("2.40.1"));
        assert!(is_older_than_latest("2.42.0"));
        assert!(!is_older_than_latest("2.43.0"));
        assert!(!is_older_than_latest("2.44.0"));
        assert!(!is_older_than_latest("custom"));
    }

    #[tokio::test]
    async fn local_ls_manager_import_activate_uninstall_and_custom_path() {
        let root = std::env::temp_dir().join(format!("agd-ls-test-{}", Uuid::new_v4()));
        let cfg_dir = root.join("config");
        let home_dir = root.join("home");
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&home_dir).unwrap();

        let manager = LsManager::with_local_home(cfg_dir, home_dir.clone());
        let local_target = ResolvedTarget {
            host: ssh::local_host(),
            transport: TargetTransport::Local,
        };

        // Create an official candidate under ~/.antigravity-hub-server
        let official_dir = home_dir.join(".antigravity-hub-server/2.40.1/bin");
        std::fs::create_dir_all(&official_dir).unwrap();
        let official_bin = official_dir.join("language_server");
        std::fs::write(&official_bin, b"fake-official-binary").unwrap();

        let initial = manager.status(&local_target).await.unwrap();
        assert_eq!(initial.host, "local");
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            assert_eq!(initial.official_candidates.len(), 1);
            assert_eq!(
                initial.official_candidates[0].path,
                official_bin.to_string_lossy()
            );
        }

        // Import official binary without modifying original
        let after_import = manager
            .import_official(
                &local_target,
                &official_bin.to_string_lossy(),
                Some("2.40.1"),
            )
            .await
            .unwrap();
        assert_eq!(after_import.active_version.as_deref(), Some("2.40.1"));
        assert_eq!(after_import.installed.len(), 1);
        assert_eq!(
            after_import.installed[0].source,
            InstalledLsSource::Imported
        );
        assert!(after_import.installed[0].active);
        assert_eq!(
            std::fs::read(&official_bin).unwrap(),
            b"fake-official-binary"
        );

        // Refuse uninstalling active version
        assert!(
            manager
                .uninstall(&local_target, "2.40.1", None)
                .await
                .is_err()
        );

        // Import a second version and switch active to it, then uninstall old
        let after_second = manager
            .import_official(
                &local_target,
                &official_bin.to_string_lossy(),
                Some("2.41.0"),
            )
            .await
            .unwrap();
        assert_eq!(after_second.active_version.as_deref(), Some("2.40.1"));

        let after_activate = manager
            .activate_marker_only(&local_target, "2.41.0")
            .await
            .unwrap();
        assert_eq!(after_activate.active_version.as_deref(), Some("2.41.0"));

        let after_uninstall = manager
            .uninstall(&local_target, "2.40.1", Some("2.41.0"))
            .await
            .unwrap();
        assert_eq!(after_uninstall.installed.len(), 1);
        assert_eq!(after_uninstall.installed[0].version, "2.41.0");

        // Set and clear custom path
        let custom_bin = root.join("my_custom_ls");
        std::fs::write(&custom_bin, b"custom-ls-bytes").unwrap();
        let with_custom = manager
            .set_custom_path(&local_target, Some(&custom_bin.to_string_lossy()))
            .await
            .unwrap();
        assert_eq!(
            with_custom.custom_path.as_deref(),
            Some(custom_bin.to_string_lossy().as_ref())
        );
        assert_eq!(with_custom.active_version.as_deref(), Some("custom"));
        assert_eq!(with_custom.installed[0].source, InstalledLsSource::Custom);

        let cleared = manager.set_custom_path(&local_target, None).await.unwrap();
        assert_eq!(cleared.custom_path, None);
        assert_eq!(cleared.active_version.as_deref(), Some("2.41.0"));

        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    #[tokio::test]
    async fn local_streaming_install_verifies_sha256_and_reports_progress() {
        use tokio::net::TcpListener;

        let payload = b"hello-language-server-binary-payload";
        let expected_sha = format_hex(&Sha256::digest(payload));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req = [0u8; 1024];
                let _ = sock.read(&mut req).await;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                sock.write_all(header.as_bytes()).await.unwrap();
                sock.write_all(payload).await.unwrap();
            }
        });

        let root = std::env::temp_dir().join(format!("agd-ls-dl-{}", Uuid::new_v4()));
        let manager = LsManager::with_local_home(root.join("cfg"), root.join("home"));
        let url = format!("http://{addr}/language_server-linux-x64");

        // Wrong checksum fails
        let default_proxy = ssh::LsProxyConfig::default();
        assert!(
            manager
                .install_local_from_url(
                    "2.40.1",
                    &url,
                    Some("0000000000000000000000000000000000000000000000000000000000000000"),
                    &default_proxy,
                    Arc::new(|_| {})
                )
                .await
                .is_err()
        );

        // Matching checksum succeeds and reports progress
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let events_cb = events.clone();
        let installed_path = manager
            .install_local_from_url(
                "2.40.1",
                &url,
                Some(&expected_sha),
                &default_proxy,
                Arc::new(move |p| events_cb.lock().unwrap().push(p)),
            )
            .await
            .unwrap();
        assert_eq!(std::fs::read(&installed_path).unwrap(), payload);
        let stages: Vec<LsInstallStage> = events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.stage.clone())
            .collect();
        assert!(stages.contains(&LsInstallStage::Downloading));
        assert!(stages.contains(&LsInstallStage::Verifying));
        assert!(stages.contains(&LsInstallStage::Activating));

        server.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalizes_windows_x86_64_and_validates_crc32_and_archive_paths() {
        assert_eq!(crc32_ieee(b"123456789"), 0xCBF4_3926);

        let (platform, supported, reason) = normalize_platform("windows", "x86_64");
        assert_eq!(platform, "windows/x86_64");
        assert!(supported);
        assert_eq!(reason, None);

        let (arm_platform, arm_supported, _) = normalize_platform("windows", "aarch64");
        assert_eq!(arm_platform, "windows/arm64");
        assert!(!arm_supported);

        assert_eq!(
            windows_installer_url("2.40.1", "4785096906113024"),
            "https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.1-4785096906113024/windows-x64/Antigravity-x64.exe"
        );
        assert_eq!(
            windows_ls_archive_match_score(r"resources\bin\language_server.exe"),
            2
        );
        assert_eq!(
            windows_ls_archive_match_score("Antigravity/resources/bin/language_server.exe"),
            2
        );
        assert_eq!(windows_ls_archive_match_score("language_server.exe"), 1);
        assert_eq!(windows_ls_archive_match_score("resources/app/index.js"), 0);
        assert_eq!(
            match_verified_sha256(
                "9120f81fc34ad378eabe75d378384c25397c9d8c1a58cc0de1538afad9e49489"
            ),
            Some("2.40.0")
        );
        assert_eq!(
            match_verified_sha256(
                "ba3ffebc12424e1232275f1b64f5b580ccd0fa7faef214943442697865748feb"
            ),
            Some("2.40.1")
        );

        let (linux_arm, linux_arm_supported, linux_arm_reason) =
            normalize_platform("Linux", "aarch64");
        assert_eq!(linux_arm, "linux/arm64");
        assert!(linux_arm_supported);
        assert_eq!(linux_arm_reason, None);
        assert_eq!(
            linux_arm64_download_url("2.40.1", "4785096906113024"),
            "https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.1-4785096906113024/unsigned/language_server-linux-arm64"
        );
        assert_eq!(
            match_verified_sha256(
                "e8d412173eb72233a753079c8967026b17f7e555eb9cb4281db0a1ede785fa83"
            ),
            Some("2.40.0")
        );
        assert_eq!(
            match_verified_sha256(
                "dc13c681174fb448e73360110d0ebd3b1d4b814e5ec98331ebc43d91c0315a3c"
            ),
            Some("2.40.1")
        );

        let (mac_arm, mac_arm_supported, mac_arm_reason) = normalize_platform("macos", "aarch64");
        assert_eq!(mac_arm, "darwin/arm64");
        assert!(mac_arm_supported);
        assert_eq!(mac_arm_reason, None);

        let (mac_x64, mac_x64_supported, mac_x64_reason) = normalize_platform("Darwin", "x86_64");
        assert_eq!(mac_x64, "darwin/x86_64");
        assert!(mac_x64_supported);
        assert_eq!(mac_x64_reason, None);

        let (remote_mac, remote_mac_supported, remote_mac_reason) =
            normalize_remote_platform("Darwin", "arm64");
        assert_eq!(remote_mac, "darwin/arm64");
        assert!(!remote_mac_supported);
        assert!(remote_mac_reason.is_some());

        let remote_mac_status = parse_remote_probe_output(
            "mac-ssh",
            "PLATFORM\tDarwin\tarm64\n",
            &HostLsConfig::default(),
        );
        assert_eq!(remote_mac_status.platform, "darwin/arm64");
        assert!(!remote_mac_status.supported);
        assert!(remote_mac_status.unsupported_reason.is_some());

        assert_eq!(
            macos_arm64_archive_url("2.40.1", "4785096906113024"),
            "https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.1-4785096906113024/darwin-arm/Antigravity.zip"
        );
        assert_eq!(
            macos_x64_archive_url("2.40.1", "4785096906113024"),
            "https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.1-4785096906113024/darwin-x64/Antigravity.zip"
        );
        assert_eq!(
            macos_ls_archive_match_score("Antigravity.app/Contents/Resources/bin/language_server"),
            3
        );
        assert_eq!(
            macos_ls_archive_match_score("resources/bin/language_server"),
            2
        );
        assert_eq!(macos_ls_archive_match_score("language_server"), 1);
        assert_eq!(
            macos_ls_archive_match_score(
                "__MACOSX/Antigravity.app/Contents/Resources/bin/language_server"
            ),
            0
        );
        assert_eq!(
            macos_ls_archive_match_score("Antigravity.app/Contents/Resources/bin/"),
            0
        );
        assert!(is_valid_macho_magic(&[0xCF, 0xFA, 0xED, 0xFE]));
        assert!(is_valid_macho_magic(&[0xCA, 0xFE, 0xBA, 0xBE]));
        assert!(!is_valid_macho_magic(b"MZ\x90\x00"));
        assert!(!is_valid_macho_magic(b"\x7FELF"));
        assert_eq!(
            match_verified_sha256(
                "0855980ab5e82b244b26006e4bcafdea8d90b7bcbd0d2b3c97401f2bb7f529f8"
            ),
            Some("2.40.1")
        );
        assert_eq!(
            match_verified_sha256(
                "b24bcf18cf32821ab1ceff18f9c7bd3f5298f2eb83c7af7ec9f037f29f76c5c8"
            ),
            Some("2.40.0")
        );
        assert_eq!(
            match_verified_sha256(
                "13aa87af1f3289e6ea09d9e9d3341350e9375844193e6ae78e09105e4ade8b3a"
            ),
            Some("2.40.1")
        );
        assert_eq!(
            match_verified_sha256(
                "22e0b2e6c2764660190a32e53d8c2ffa97de6167204471f22945ebd7ce3eb35b"
            ),
            Some("2.40.0")
        );
        for sha in [
            "fb506c0eb38e581d4e46fe80a8c18f44cf1e74165166ace534e8aeb30400c9bc",
            "163a4ac3feaa13251d9a8a27017bea12ce3ce89e8896eb16efc57b20e99a4d26",
            "2d697d329d0653b2cc0252898e2bf59e877d977aa9e53e554c89f8a6dc91073c",
            "9280007552372f173c275e62891deec87361f016411e28ee97007771ec5cda81",
            "4467cb0f9346a5978bcb0f954f445c78bd1bc16f9bbdb33fe5423d785855fbfd",
        ] {
            assert_eq!(match_verified_sha256(sha), Some("2.42.0"));
        }
        for sha in [
            "9f1d7e6c8a4c6b6121e47a24209f28e5756048e998f7d4c9a111006170bb97f7",
            "8da1efd51691f39cd0cdd6c51904fc176861fc2b7a65de89a76882cc8273e6a5",
            "549edf224263ae64d0fda3c66f7d27357f207b6260d9d6e023fc3400e584f3d8",
            "f99dd61feaf00864f1a22759ff58969b4b9329b81f28ceaef5b24665b5b8fa30",
            "d154650cbfdc83cfa1710fad0b0b321b76f3e42e99f1e2aa3dbe4d05ff9b5a69",
        ] {
            assert_eq!(match_verified_sha256(sha), Some("2.43.0"));
        }
    }

    fn build_test_macos_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write as _;
        use zip::write::SimpleFileOptions;

        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let opts =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, bytes) in entries {
            writer.start_file(*name, opts).unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn make_fake_macho_payload(size: usize) -> Vec<u8> {
        let mut payload = vec![0u8; size.max(2048)];
        payload[0..4].copy_from_slice(&[0xCF, 0xFA, 0xED, 0xFE]);
        for (i, byte) in payload.iter_mut().enumerate().skip(4) {
            *byte = ((i.wrapping_mul(31).wrapping_add(7)) & 0xFF) as u8;
        }
        payload
    }

    #[test]
    fn extracts_macos_ls_from_zip_and_validates_macho() {
        let root = std::env::temp_dir().join(format!("agd-mac-zip-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();

        let macho_payload = make_fake_macho_payload(4096);
        let expected_sha = format_hex(&Sha256::digest(&macho_payload));
        let zip_bytes = build_test_macos_zip(&[
            (
                "__MACOSX/Antigravity.app/Contents/Resources/bin/language_server",
                b"not-real",
            ),
            ("Antigravity.app/Contents/Info.plist", b"<plist/>"),
            (
                "Antigravity.app/Contents/Resources/bin/language_server",
                &macho_payload,
            ),
        ]);
        let zip_path = root.join("Antigravity.zip");
        std::fs::write(&zip_path, &zip_bytes).unwrap();

        let out_path = root.join("language_server");
        let mut progress_calls = 0usize;
        let (size, sha) = extract_macos_ls_from_zip(&zip_path, &out_path, |_, _| {
            progress_calls += 1;
        })
        .unwrap();
        assert_eq!(size, macho_payload.len() as u64);
        assert_eq!(sha, expected_sha);
        assert!(progress_calls >= 2);
        assert_eq!(std::fs::read(&out_path).unwrap(), macho_payload);

        // Non-Mach-O payload must be rejected
        let bad_zip_bytes = build_test_macos_zip(&[(
            "Antigravity.app/Contents/Resources/bin/language_server",
            &vec![b'A'; 4096],
        )]);
        let bad_zip_path = root.join("bad.zip");
        std::fs::write(&bad_zip_path, &bad_zip_bytes).unwrap();
        let bad_out = root.join("bad_ls");
        assert!(extract_macos_ls_from_zip(&bad_zip_path, &bad_out, |_, _| {}).is_err());

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn local_macos_archive_install_uses_range_and_falls_back_to_full_zip() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::net::TcpListener;

        let macho_payload = make_fake_macho_payload(16 * 1024);
        let expected_sha = format_hex(&Sha256::digest(&macho_payload));
        // Create incompressible padding entries so the full ZIP is much larger than the LS entry
        let mut padding = vec![0u8; 256 * 1024];
        let mut lcg: u64 = 0x1234_5678_9ABC_DEF0;
        for b in &mut padding {
            lcg = lcg.wrapping_mul(6364136223846793005).wrapping_add(1);
            *b = (lcg >> 33) as u8;
        }
        let zip_bytes = Arc::new(build_test_macos_zip(&[
            ("Antigravity.app/Contents/Resources/app.asar", &padding),
            (
                "Antigravity.app/Contents/Resources/bin/language_server",
                &macho_payload,
            ),
            ("Antigravity.app/Contents/Frameworks/blob.bin", &padding),
        ]));
        let full_zip_len = zip_bytes.len() as u64;

        async fn spawn_zip_server(
            data: Arc<Vec<u8>>,
            support_range: bool,
        ) -> (std::net::SocketAddr, Arc<AtomicU64>, tokio::task::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let bytes_sent = Arc::new(AtomicU64::new(0));
            let bytes_sent_srv = bytes_sent.clone();

            let handle = tokio::spawn(async move {
                loop {
                    let Ok((mut sock, _)) = listener.accept().await else {
                        break;
                    };
                    let data = data.clone();
                    let bytes_sent_srv = bytes_sent_srv.clone();
                    tokio::spawn(async move {
                        let mut req_buf = vec![0u8; 4096];
                        let Ok(n) = sock.read(&mut req_buf).await else {
                            return;
                        };
                        let req_text = String::from_utf8_lossy(&req_buf[..n]);
                        let first_line = req_text.lines().next().unwrap_or("");
                        let is_head = first_line.starts_with("HEAD ");
                        let range_hdr = req_text.lines().find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            k.trim()
                                .eq_ignore_ascii_case("range")
                                .then(|| v.trim().to_owned())
                        });

                        if is_head {
                            let accept = if support_range { "bytes" } else { "none" };
                            let hdr = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nAccept-Ranges: {accept}\r\nConnection: close\r\n\r\n",
                                data.len()
                            );
                            let _ = sock.write_all(hdr.as_bytes()).await;
                            return;
                        }

                        if support_range
                            && let Some(range) = range_hdr.and_then(|r| r.strip_prefix("bytes=").map(str::to_owned))
                            && let Some((s, e)) = range.split_once('-')
                            && let (Ok(start), Ok(end)) = (s.parse::<usize>(), e.parse::<usize>())
                            && start <= end
                            && end < data.len()
                        {
                            let slice = &data[start..=end];
                            let hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
                                slice.len(),
                                data.len()
                            );
                            let _ = sock.write_all(hdr.as_bytes()).await;
                            let _ = sock.write_all(slice).await;
                            bytes_sent_srv.fetch_add(slice.len() as u64, Ordering::Relaxed);
                            return;
                        }

                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(&data).await;
                        bytes_sent_srv.fetch_add(data.len() as u64, Ordering::Relaxed);
                    });
                }
            });
            (addr, bytes_sent, handle)
        }

        let root = std::env::temp_dir().join(format!("agd-mac-install-{}", Uuid::new_v4()));
        let manager = LsManager::with_local_home(root.join("cfg"), root.join("home"));

        // 1. Range-capable server: only downloads the LS entry (far less than full ZIP)
        let (range_addr, range_bytes, range_srv) =
            spawn_zip_server(zip_bytes.clone(), true).await;
        let range_url = format!("http://{range_addr}/darwin-arm/Antigravity.zip");

        // Wrong checksum must fail cleanly without leaving final binary
        let default_proxy = ssh::LsProxyConfig::default();
        assert!(
            manager
                .install_local_macos_archive(
                    "2.40.1",
                    &range_url,
                    Some("0000000000000000000000000000000000000000000000000000000000000000"),
                    &default_proxy,
                    Arc::new(|_| {}),
                )
                .await
                .is_err()
        );
        assert!(
            !root
                .join("home/.antigravity-desktop/versions/2.40.1/language_server")
                .exists()
        );

        let bytes_before_good = range_bytes.load(Ordering::Relaxed);
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let events_cb = events.clone();
        let installed_path = manager
            .install_local_macos_archive(
                "2.40.1",
                &range_url,
                Some(&expected_sha),
                &default_proxy,
                Arc::new(move |p| events_cb.lock().unwrap().push(p)),
            )
            .await
            .unwrap();
        let transferred_for_good = range_bytes.load(Ordering::Relaxed) - bytes_before_good;
        assert!(
            transferred_for_good < full_zip_len / 5,
            "Expected Range download ({transferred_for_good} B) to be far smaller than full ZIP ({full_zip_len} B)"
        );
        assert_eq!(std::fs::read(&installed_path).unwrap(), macho_payload);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&installed_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
        }
        let stages: Vec<LsInstallStage> = events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.stage.clone())
            .collect();
        assert!(stages.contains(&LsInstallStage::Downloading));
        assert!(stages.contains(&LsInstallStage::Extracting));
        assert!(stages.contains(&LsInstallStage::Verifying));
        assert!(stages.contains(&LsInstallStage::Activating));
        range_srv.abort();

        // 2. Non-Range server: automatically falls back to full ZIP download
        let (full_addr, full_bytes, full_srv) =
            spawn_zip_server(zip_bytes.clone(), false).await;
        let full_url = format!("http://{full_addr}/darwin-arm/Antigravity.zip");
        let fallback_path = manager
            .install_local_macos_archive(
                "2.40.0",
                &full_url,
                Some(&expected_sha),
                &default_proxy,
                Arc::new(|_| {}),
            )
            .await
            .unwrap();
        assert_eq!(full_bytes.load(Ordering::Relaxed), full_zip_len);
        assert_eq!(std::fs::read(&fallback_path).unwrap(), macho_payload);
        full_srv.abort();

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn extracts_macos_ls_from_real_archive_when_env_set() {
        if std::env::var("AGD_TEST_MACOS_LS_LIVE").ok().as_deref() != Some("1") {
            return;
        }
        let root = std::env::temp_dir().join(format!("agd-mac-live-{}", Uuid::new_v4()));
        let manager = LsManager::with_local_home(root.join("cfg"), root.join("home"));
        let url = macos_arm64_archive_url("2.40.1", "4785096906113024");
        let expected_sha = macos_arm64_verified_sha256("2.40.1");
        let started = Instant::now();
        let stages = Arc::new(std::sync::Mutex::new(Vec::new()));
        let stages_cb = stages.clone();
        let path = manager
            .install_local_macos_archive(
                "2.40.1",
                &url,
                expected_sha,
                &ssh::LsProxyConfig::default(),
                Arc::new(move |p| stages_cb.lock().unwrap().push(p.stage)),
            )
            .await
            .unwrap();
        let meta = std::fs::metadata(&path).unwrap();
        eprintln!(
            "EXTRACTED_MAC_LS bytes={} elapsed_ms={} path={}",
            meta.len(),
            started.elapsed().as_millis(),
            path.display()
        );
        assert!(meta.len() > 100 * 1024 * 1024);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn extracts_windows_ls_from_real_installer_when_env_set() {
        let Ok(installer) = std::env::var("AGD_TEST_WIN_INSTALLER") else {
            return;
        };
        let out = std::env::temp_dir().join(format!("agd-win-ls-extract-{}.exe", Uuid::new_v4()));
        let started = Instant::now();
        let mut progress_calls = 0usize;
        let (bytes, sha) =
            extract_windows_ls_from_installer(Path::new(&installer), &out, |_, _| {
                progress_calls += 1;
            })
            .unwrap();
        let elapsed = started.elapsed();
        eprintln!(
            "EXTRACTED_WIN_LS bytes={bytes} sha256={sha} elapsed_ms={} progress_calls={progress_calls}",
            elapsed.as_millis()
        );
        assert!(bytes > 100 * 1024 * 1024);
        assert!(progress_calls > 0);
        let _ = std::fs::remove_file(&out);
    }

    #[test]
    fn apply_ls_proxy_builds_reqwest_clients_for_system_direct_http_and_socks5h() {
        for cfg in [
            ssh::LsProxyConfig::default(),
            ssh::LsProxyConfig {
                mode: ssh::LsProxyMode::Direct,
                url: String::new(),
                no_proxy: String::new(),
            },
            ssh::LsProxyConfig {
                mode: ssh::LsProxyMode::Custom,
                url: "http://127.0.0.1:7890".into(),
                no_proxy: "internal.corp".into(),
            },
            ssh::LsProxyConfig {
                mode: ssh::LsProxyMode::Custom,
                url: "socks5h://u:p@127.0.0.1:7891".into(),
                no_proxy: String::new(),
            },
        ] {
            let client = apply_ls_proxy_to_client_builder(
                reqwest::Client::builder().timeout(Duration::from_secs(5)),
                &cfg,
            )
            .and_then(|b| b.build().map_err(anyhow::Error::from));
            assert!(client.is_ok(), "failed to build reqwest client for {cfg:?}: {client:?}");
        }
    }
}
