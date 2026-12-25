use anyhow::{Context, Result, bail};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::time::Duration;
use tauri::{AppHandle, Runtime, ipc::Channel};
use tauri_plugin_updater::UpdaterExt;
use tokio::fs;
use tokio::sync::Mutex;
use url::Url;
use uuid::Uuid;

pub const UPDATE_CHANNEL_FILE: &str = "update_channel.json";

pub const GITHUB_REPO_OWNER: &str = "ZhuAndiliba";
pub const GITHUB_REPO_NAME: &str = "anticode";
pub const GITHUB_LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/ZhuAndiliba/anticode/releases/latest";
pub const GITHUB_RELEASES_LIST_API: &str =
    "https://api.github.com/repos/ZhuAndiliba/anticode/releases?per_page=30";
pub const GITHUB_LATEST_RELEASE_URL: &str =
    "https://github.com/ZhuAndiliba/anticode/releases/latest";
pub const GITHUB_RELEASES_URL: &str =
    "https://github.com/ZhuAndiliba/anticode/releases";
pub const GITHUB_STABLE_UPDATER_ENDPOINT: &str =
    "https://github.com/ZhuAndiliba/anticode/releases/latest/download/latest.json";
pub const GITHUB_DEV_UPDATER_ENDPOINT: &str =
    "https://github.com/ZhuAndiliba/anticode/releases/download/dev-latest/latest-{{target}}-{{arch}}.json";
pub const CURRENT_APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum UpdateChannel {
    #[default]
    Stable,
    Dev,
}

impl UpdateChannel {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some(v) if v.eq_ignore_ascii_case("dev") => Self::Dev,
            _ => Self::Stable,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredUpdateChannel {
    channel: UpdateChannel,
}

fn update_channel_path(config_dir: &Path) -> PathBuf {
    config_dir.join(UPDATE_CHANNEL_FILE)
}

pub async fn load_local_update_channel(config_dir: &Path) -> Option<UpdateChannel> {
    let bytes = fs::read(update_channel_path(config_dir)).await.ok()?;
    let stored: StoredUpdateChannel = serde_json::from_slice(&bytes).ok()?;
    Some(stored.channel)
}

pub async fn save_local_update_channel(
    config_dir: &Path,
    channel: UpdateChannel,
) -> Result<UpdateChannel> {
    fs::create_dir_all(config_dir)
        .await
        .with_context(|| format!("创建配置目录失败：{}", config_dir.display()))?;
    let path = update_channel_path(config_dir);
    let tmp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(&StoredUpdateChannel { channel })?;
    fs::write(&tmp, bytes)
        .await
        .with_context(|| format!("写入临时更新通道文件失败：{}", tmp.display()))?;
    if let Err(err) = fs::rename(&tmp, &path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err).with_context(|| format!("保存更新通道配置失败：{}", path.display()));
    }
    Ok(channel)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedUpdateInfo {
    pub update_id: u64,
    pub current_version: String,
    pub version: String,
    pub date: Option<String>,
    pub body: Option<String>,
    pub channel: UpdateChannel,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum UpdateDownloadEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        content_length: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Progress {
        chunk_length: usize,
    },
    Finished,
}

#[derive(Default)]
pub struct PendingUpdateStore {
    next_id: AtomicU64,
    current: Mutex<Option<(u64, tauri_plugin_updater::Update)>>,
}

impl PendingUpdateStore {
    pub async fn store(&self, update: tauri_plugin_updater::Update) -> u64 {
        let id = self.next_id.fetch_add(1, AtomicOrdering::Relaxed) + 1;
        let mut guard = self.current.lock().await;
        *guard = Some((id, update));
        id
    }

    pub async fn clear(&self) {
        let mut guard = self.current.lock().await;
        *guard = None;
    }

    pub async fn get_cloned(&self, expected_id: u64) -> Result<tauri_plugin_updater::Update> {
        let guard = self.current.lock().await;
        match guard.as_ref() {
            Some((id, update)) if *id == expected_id => Ok(update.clone()),
            _ => bail!("更新包状态已失效，请重新检查更新。"),
        }
    }

    pub async fn clear_if_matches(&self, expected_id: u64) {
        let mut guard = self.current.lock().await;
        if guard.as_ref().is_some_and(|(id, _)| *id == expected_id) {
            *guard = None;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FallbackUpdateStatus {
    UpToDate,
    UpdateAvailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackUpdateCheck {
    pub status: FallbackUpdateStatus,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_url: String,
    pub notes: Option<String>,
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Vec<PreIdent>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PreIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (PreIdent::Numeric(a), PreIdent::Numeric(b)) => a.cmp(b),
            (PreIdent::Numeric(_), PreIdent::AlphaNumeric(_)) => Ordering::Less,
            (PreIdent::AlphaNumeric(_), PreIdent::Numeric(_)) => Ordering::Greater,
            (PreIdent::AlphaNumeric(a), PreIdent::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(other.pre.iter()) {
                        let ord = a.cmp(b);
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                    self.pre.len().cmp(&other.pre.len())
                }
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub fn normalize_version_str(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
}

pub fn parse_semver(raw: &str) -> Option<SemVer> {
    let normalized = normalize_version_str(raw);
    if normalized.is_empty() {
        return None;
    }
    // Strip optional +build metadata (ignored for precedence per SemVer 2.0.0)
    let without_build = match normalized.split_once('+') {
        Some((before, build)) => {
            if build.is_empty() {
                return None;
            }
            before
        }
        None => normalized,
    };
    let (core, pre_str) = match without_build.split_once('-') {
        Some((before, pre)) => {
            if pre.is_empty() {
                return None;
            }
            (before, Some(pre))
        }
        None => (without_build, None),
    };

    let mut parts = core.split('.');
    let major = parse_numeric_part(parts.next()?)?;
    let minor = parse_numeric_part(parts.next()?)?;
    let patch = parse_numeric_part(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }

    let mut pre = Vec::new();
    if let Some(pre_raw) = pre_str {
        for ident in pre_raw.split('.') {
            if ident.is_empty()
                || !ident
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return None;
            }
            if ident.bytes().all(|b| b.is_ascii_digit()) {
                let num = ident.parse::<u64>().ok()?;
                pre.push(PreIdent::Numeric(num));
            } else {
                pre.push(PreIdent::AlphaNumeric(ident.to_owned()));
            }
        }
    }

    Some(SemVer {
        major,
        minor,
        patch,
        pre,
    })
}

fn parse_numeric_part(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse::<u64>().ok()
}

pub fn is_newer_version(current: &str, latest: &str) -> Option<bool> {
    let cur = parse_semver(current)?;
    let lat = parse_semver(latest)?;
    Some(lat > cur)
}

pub fn sanitize_release_url(raw: Option<&str>) -> String {
    let Some(candidate) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return GITHUB_RELEASES_URL.to_owned();
    };
    let Ok(parsed) = Url::parse(candidate) else {
        return GITHUB_RELEASES_URL.to_owned();
    };
    if parsed.scheme() != "https" {
        return GITHUB_RELEASES_URL.to_owned();
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return GITHUB_RELEASES_URL.to_owned();
    }
    let host_ok = matches!(
        parsed.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("github.com") | Some("www.github.com")
    );
    if !host_ok {
        return GITHUB_RELEASES_URL.to_owned();
    }
    let expected_prefix = format!(
        "/{}/{}/releases",
        GITHUB_REPO_OWNER.to_ascii_lowercase(),
        GITHUB_REPO_NAME.to_ascii_lowercase()
    );
    let path_lower = parsed.path().to_ascii_lowercase();
    if path_lower == expected_prefix || path_lower.starts_with(&format!("{expected_prefix}/")) {
        parsed.to_string()
    } else {
        GITHUB_RELEASES_URL.to_owned()
    }
}

#[derive(Debug, Deserialize)]
struct GithubLatestRelease {
    tag_name: String,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    published_at: Option<String>,
}

pub fn pick_higher_semver_candidate<T>(
    candidates: Vec<(UpdateChannel, String, T)>,
) -> Option<(UpdateChannel, String, T)> {
    let mut best: Option<(SemVer, UpdateChannel, String, T)> = None;
    for (channel, version, item) in candidates {
        let Some(parsed) = parse_semver(&version) else {
            continue;
        };
        let replace = match best.as_ref() {
            None => true,
            Some((best_ver, best_channel, _, _)) => match parsed.cmp(best_ver) {
                Ordering::Greater => true,
                Ordering::Equal => {
                    *best_channel == UpdateChannel::Dev && channel == UpdateChannel::Stable
                }
                Ordering::Less => false,
            },
        };
        if replace {
            best = Some((parsed, channel, version, item));
        }
    }
    best.map(|(_, channel, version, item)| (channel, version, item))
}

fn is_missing_dev_manifest_error(err: &tauri_plugin_updater::Error) -> bool {
    matches!(
        err,
        tauri_plugin_updater::Error::ReleaseNotFound
            | tauri_plugin_updater::Error::TargetNotFound(_)
            | tauri_plugin_updater::Error::TargetsNotFound(_)
    )
}

async fn check_single_signed_endpoint<R: Runtime>(
    app: &AppHandle<R>,
    endpoint: &str,
    timeout: Duration,
) -> std::result::Result<Option<tauri_plugin_updater::Update>, tauri_plugin_updater::Error> {
    let url = Url::parse(endpoint)?;
    let updater = app
        .updater_builder()
        .endpoints(vec![url])?
        .timeout(timeout)
        .build()?;
    updater.check().await
}

pub async fn check_signed_update<R: Runtime>(
    app: &AppHandle<R>,
    store: &PendingUpdateStore,
    channel: UpdateChannel,
    timeout_ms: Option<u64>,
) -> Result<Option<SignedUpdateInfo>> {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(10_000).clamp(2_000, 60_000));

    let chosen: Option<(UpdateChannel, tauri_plugin_updater::Update)> = match channel {
        UpdateChannel::Stable => {
            match check_single_signed_endpoint(app, GITHUB_STABLE_UPDATER_ENDPOINT, timeout).await {
                Ok(Some(update)) => Some((UpdateChannel::Stable, update)),
                Ok(None) => None,
                Err(err) => return Err(anyhow::anyhow!(err.to_string())),
            }
        }
        UpdateChannel::Dev => {
            let (dev_res, stable_res) = tokio::join!(
                check_single_signed_endpoint(app, GITHUB_DEV_UPDATER_ENDPOINT, timeout),
                check_single_signed_endpoint(app, GITHUB_STABLE_UPDATER_ENDPOINT, timeout),
            );
            let mut candidates: Vec<(UpdateChannel, String, tauri_plugin_updater::Update)> =
                Vec::new();
            let mut any_succeeded = false;
            let mut first_error: Option<tauri_plugin_updater::Error> = None;

            match dev_res {
                Ok(Some(update)) => {
                    any_succeeded = true;
                    let version = update.version.clone();
                    candidates.push((UpdateChannel::Dev, version, update));
                }
                Ok(None) => {
                    any_succeeded = true;
                }
                Err(err) => {
                    if !is_missing_dev_manifest_error(&err) {
                        first_error = Some(err);
                    }
                }
            }

            match stable_res {
                Ok(Some(update)) => {
                    any_succeeded = true;
                    let version = update.version.clone();
                    candidates.push((UpdateChannel::Stable, version, update));
                }
                Ok(None) => {
                    any_succeeded = true;
                }
                Err(err) => {
                    if first_error.is_none() {
                        first_error = Some(err);
                    }
                }
            }

            if let Some((best_channel, _, best_update)) = pick_higher_semver_candidate(candidates) {
                Some((best_channel, best_update))
            } else if any_succeeded {
                None
            } else if let Some(err) = first_error {
                return Err(anyhow::anyhow!(err.to_string()));
            } else {
                bail!("未找到可用的更新清单");
            }
        }
    };

    let Some((resolved_channel, update)) = chosen else {
        store.clear().await;
        return Ok(None);
    };

    let date = update
        .raw_json
        .get("pub_date")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let current_version = update.current_version.clone();
    let version = update.version.clone();
    let body = update.body.clone();
    let update_id = store.store(update).await;

    Ok(Some(SignedUpdateInfo {
        update_id,
        current_version,
        version,
        date,
        body,
        channel: resolved_channel,
    }))
}

pub async fn install_signed_update(
    store: &PendingUpdateStore,
    update_id: u64,
    on_event: Channel<UpdateDownloadEvent>,
) -> Result<()> {
    let update = store.get_cloned(update_id).await?;
    let mut first_chunk = true;
    update
        .download_and_install(
            |chunk_length, content_length| {
                if first_chunk {
                    first_chunk = false;
                    let _ = on_event.send(UpdateDownloadEvent::Started { content_length });
                }
                let _ = on_event.send(UpdateDownloadEvent::Progress { chunk_length });
            },
            || {
                let _ = on_event.send(UpdateDownloadEvent::Finished);
            },
        )
        .await
        .map_err(|err| anyhow::anyhow!(err.to_string()))?;
    store.clear_if_matches(update_id).await;
    Ok(())
}

pub fn parse_github_releases_list_response(
    raw_json: &str,
    current_version: &str,
    channel: UpdateChannel,
) -> Result<FallbackUpdateCheck> {
    let releases: Vec<GithubLatestRelease> =
        serde_json::from_str(raw_json).context("解析 GitHub Releases 列表响应失败")?;
    let current = normalize_version_str(current_version).to_owned();
    let Some(cur_semver) = parse_semver(&current) else {
        bail!("无法解析当前版本号：{current_version}");
    };

    let mut best: Option<(SemVer, GithubLatestRelease)> = None;
    for release in releases {
        if release.draft {
            continue;
        }
        if channel == UpdateChannel::Stable && release.prerelease {
            continue;
        }
        let Some(ver) = parse_semver(&release.tag_name) else {
            continue;
        };
        let replace = match best.as_ref() {
            None => true,
            Some((best_ver, best_rel)) => match ver.cmp(best_ver) {
                Ordering::Greater => true,
                Ordering::Equal => best_rel.prerelease && !release.prerelease,
                Ordering::Less => false,
            },
        };
        if replace {
            best = Some((ver, release));
        }
    }

    let Some((best_ver, best_release)) = best else {
        return Ok(FallbackUpdateCheck {
            status: FallbackUpdateStatus::UpToDate,
            current_version: current,
            latest_version: None,
            release_url: GITHUB_RELEASES_URL.to_owned(),
            notes: None,
            published_at: None,
        });
    };

    let latest_norm = normalize_version_str(&best_release.tag_name).to_owned();
    let release_url = sanitize_release_url(best_release.html_url.as_deref());
    if best_ver <= cur_semver {
        return Ok(FallbackUpdateCheck {
            status: FallbackUpdateStatus::UpToDate,
            current_version: current,
            latest_version: Some(latest_norm),
            release_url,
            notes: None,
            published_at: best_release.published_at,
        });
    }

    let notes = best_release
        .body
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    Ok(FallbackUpdateCheck {
        status: FallbackUpdateStatus::UpdateAvailable,
        current_version: current,
        latest_version: Some(latest_norm),
        release_url,
        notes,
        published_at: best_release.published_at,
    })
}

pub fn parse_github_release_response(
    raw_json: &str,
    current_version: &str,
) -> Result<FallbackUpdateCheck> {
    let release: GithubLatestRelease =
        serde_json::from_str(raw_json).context("解析 GitHub Release 响应失败")?;
    let current = normalize_version_str(current_version).to_owned();
    let latest_norm = normalize_version_str(&release.tag_name).to_owned();
    let release_url = sanitize_release_url(release.html_url.as_deref());

    let Some(newer) = is_newer_version(&current, &latest_norm) else {
        bail!(
            "无法比较版本号：current={}, latest={}",
            current_version,
            release.tag_name
        );
    };

    if release.draft || !newer {
        return Ok(FallbackUpdateCheck {
            status: FallbackUpdateStatus::UpToDate,
            current_version: current,
            latest_version: Some(latest_norm),
            release_url,
            notes: None,
            published_at: release.published_at,
        });
    }

    let notes = release
        .body
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    Ok(FallbackUpdateCheck {
        status: FallbackUpdateStatus::UpdateAvailable,
        current_version: current,
        latest_version: Some(latest_norm),
        release_url,
        notes,
        published_at: release.published_at,
    })
}

pub fn parse_release_tag_from_redirect_location(
    location: &str,
    current_version: &str,
) -> Result<FallbackUpdateCheck> {
    let resolved = Url::parse(location)
        .or_else(|_| Url::parse(GITHUB_RELEASES_URL).and_then(|base| base.join(location)))
        .context("解析 GitHub Release 重定向地址失败")?;
    let host_ok = resolved.scheme() == "https"
        && matches!(
            resolved.host_str().map(str::to_ascii_lowercase).as_deref(),
            Some("github.com") | Some("www.github.com")
        );
    if !host_ok {
        bail!("GitHub Release 重定向目标不受信任");
    }
    let safe_url = sanitize_release_url(Some(resolved.as_str()));
    let prefix = format!(
        "/{}/{}/releases/tag/",
        GITHUB_REPO_OWNER.to_ascii_lowercase(),
        GITHUB_REPO_NAME.to_ascii_lowercase()
    );
    let path_lower = resolved.path().to_ascii_lowercase();
    let Some(suffix) = path_lower.strip_prefix(&prefix) else {
        bail!("GitHub Release 重定向未指向版本标签");
    };
    let tag_len = suffix.split('/').next().unwrap_or_default().len();
    let original_after_prefix = &resolved.path()[prefix.len()..];
    let raw_tag = original_after_prefix[..tag_len].trim();
    if raw_tag.is_empty() {
        bail!("GitHub Release 标签为空");
    }

    let current = normalize_version_str(current_version).to_owned();
    let latest_norm = normalize_version_str(raw_tag).to_owned();
    let Some(newer) = is_newer_version(&current, &latest_norm) else {
        bail!("无法比较版本号：current={current_version}, latest={raw_tag}");
    };

    Ok(FallbackUpdateCheck {
        status: if newer {
            FallbackUpdateStatus::UpdateAvailable
        } else {
            FallbackUpdateStatus::UpToDate
        },
        current_version: current,
        latest_version: Some(latest_norm),
        release_url: safe_url,
        notes: None,
        published_at: None,
    })
}

fn format_reqwest_error(err: &reqwest::Error) -> anyhow::Error {
    if err.is_timeout() {
        anyhow::anyhow!("连接 GitHub 超时，请检查网络或代理设置后重试。")
    } else if err.is_connect() {
        anyhow::anyhow!("无法连接 GitHub，请检查网络或代理设置后重试。")
    } else {
        anyhow::anyhow!("请求 GitHub Releases 失败，请检查网络后重试。")
    }
}

async fn check_github_latest_release_via_redirect(user_agent: &str) -> Result<FallbackUpdateCheck> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(user_agent)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .context("初始化更新检查 HTTP 客户端失败")?;
    let response = client
        .get(GITHUB_LATEST_RELEASE_URL)
        .send()
        .await
        .map_err(|err| format_reqwest_error(&err))?;

    if response.status().is_redirection()
        && let Some(location) = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
    {
        return parse_release_tag_from_redirect_location(location, CURRENT_APP_VERSION);
    }

    bail!("GitHub API 已达速率限制，请稍后重试或直接前往 GitHub Releases 查看。")
}

pub async fn check_github_latest_release() -> Result<FallbackUpdateCheck> {
    check_github_latest_release_for_channel(UpdateChannel::Stable).await
}

pub async fn check_github_latest_release_for_channel(
    channel: UpdateChannel,
) -> Result<FallbackUpdateCheck> {
    let user_agent = format!("anticode/{CURRENT_APP_VERSION}");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(user_agent.clone())
        .build()
        .context("初始化更新检查 HTTP 客户端失败")?;

    let api_url = match channel {
        UpdateChannel::Stable => GITHUB_LATEST_RELEASE_API,
        UpdateChannel::Dev => GITHUB_RELEASES_LIST_API,
    };

    let response = client
        .get(api_url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|err| format_reqwest_error(&err))?;

    if response.status() == StatusCode::NOT_FOUND {
        return Ok(FallbackUpdateCheck {
            status: FallbackUpdateStatus::UpToDate,
            current_version: normalize_version_str(CURRENT_APP_VERSION).to_owned(),
            latest_version: None,
            release_url: GITHUB_RELEASES_URL.to_owned(),
            notes: None,
            published_at: None,
        });
    }

    let status = response.status();
    if status == StatusCode::FORBIDDEN || status == StatusCode::TOO_MANY_REQUESTS {
        return check_github_latest_release_via_redirect(&user_agent).await;
    }

    if !status.is_success() {
        bail!(
            "GitHub Releases 接口返回 HTTP {}，请稍后重试。",
            status.as_u16()
        );
    }
    let body = response
        .text()
        .await
        .context("读取 GitHub Releases 响应体失败")?;
    match channel {
        UpdateChannel::Stable => parse_github_release_response(&body, CURRENT_APP_VERSION),
        UpdateChannel::Dev => {
            parse_github_releases_list_response(&body, CURRENT_APP_VERSION, UpdateChannel::Dev)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_compares_standard_and_prefixed_versions() {
        assert_eq!(is_newer_version("0.3.4", "v0.3.5"), Some(true));
        assert_eq!(is_newer_version("v0.3.4", "0.4.0"), Some(true));
        assert_eq!(is_newer_version("0.3.4", "1.0.0"), Some(true));
        assert_eq!(is_newer_version("0.9.9", "0.10.0"), Some(true));
        assert_eq!(is_newer_version("0.3.4", "v0.3.4"), Some(false));
        assert_eq!(is_newer_version("0.3.4", "V0.3.4"), Some(false));
        assert_eq!(is_newer_version("0.3.4", "v0.3.3"), Some(false));
        assert_eq!(is_newer_version("0.4.0", "0.3.99"), Some(false));
    }

    #[test]
    fn semver_handles_prerelease_and_build_metadata() {
        assert_eq!(is_newer_version("0.3.5-rc.1", "0.3.5"), Some(true));
        assert_eq!(is_newer_version("0.3.5", "0.3.5-rc.1"), Some(false));
        assert_eq!(is_newer_version("0.3.5-alpha.1", "0.3.5-alpha.2"), Some(true));
        assert_eq!(is_newer_version("0.3.5-alpha.2", "0.3.5-alpha.10"), Some(true));
        assert_eq!(is_newer_version("0.3.5-alpha.1", "0.3.5-beta.1"), Some(true));
        assert_eq!(is_newer_version("0.3.4+build.1", "0.3.4+build.2"), Some(false));
        assert_eq!(is_newer_version("0.3.4+abc", "0.3.5+def"), Some(true));
    }

    #[test]
    fn semver_rejects_invalid_strings() {
        assert_eq!(parse_semver(""), None);
        assert_eq!(parse_semver("v"), None);
        assert_eq!(parse_semver("0.3"), None);
        assert_eq!(parse_semver("0.3.4.5"), None);
        assert_eq!(parse_semver("0.3.x"), None);
        assert_eq!(parse_semver("0.3.4-"), None);
        assert_eq!(parse_semver("0.3.4+"), None);
        assert_eq!(is_newer_version("0.3.4", "nightly"), None);
    }

    #[test]
    fn parse_github_release_detects_newer_unsigned_release() {
        let json = r#"{
            "tag_name": "v0.3.5",
            "name": "v0.3.5",
            "html_url": "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.5",
            "body": "  修复 macOS 标题栏与检查更新问题。\n",
            "draft": false,
            "prerelease": false,
            "published_at": "2026-12-17T10:00:00Z"
        }"#;

        let res = parse_github_release_response(json, "0.3.4").expect("should parse");
        assert_eq!(res.status, FallbackUpdateStatus::UpdateAvailable);
        assert_eq!(res.current_version, "0.3.4");
        assert_eq!(res.latest_version.as_deref(), Some("0.3.5"));
        assert_eq!(
            res.release_url,
            "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.5"
        );
        assert_eq!(res.notes.as_deref(), Some("修复 macOS 标题栏与检查更新问题。"));
        assert_eq!(res.published_at.as_deref(), Some("2026-12-17T10:00:00Z"));
    }

    #[test]
    fn parse_github_release_reports_up_to_date_for_same_or_older_or_draft() {
        let same_json = r#"{
            "tag_name": "v0.3.4",
            "html_url": "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.4",
            "body": "未签名的桌面安装包，不提供自动更新。",
            "draft": false
        }"#;
        let same = parse_github_release_response(same_json, "0.3.4").expect("should parse");
        assert_eq!(same.status, FallbackUpdateStatus::UpToDate);
        assert_eq!(same.current_version, "0.3.4");
        assert_eq!(same.latest_version.as_deref(), Some("0.3.4"));
        assert_eq!(same.notes, None);

        let draft_json = r#"{
            "tag_name": "v0.4.0",
            "html_url": "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.4.0",
            "body": "草稿",
            "draft": true
        }"#;
        let draft = parse_github_release_response(draft_json, "0.3.4").expect("should parse");
        assert_eq!(draft.status, FallbackUpdateStatus::UpToDate);
        assert_eq!(draft.notes, None);
    }

    #[test]
    fn parse_github_release_sanitizes_untrusted_urls_and_handles_empty_body() {
        let json = r#"{
            "tag_name": "v0.3.6",
            "html_url": "https://evil.example.com/phish",
            "body": "   \n  "
        }"#;
        let res = parse_github_release_response(json, "0.3.4").expect("should parse");
        assert_eq!(res.status, FallbackUpdateStatus::UpdateAvailable);
        assert_eq!(res.release_url, GITHUB_RELEASES_URL);
        assert_eq!(res.notes, None);

        assert_eq!(
            sanitize_release_url(Some("javascript:alert(1)")),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some("http://github.com/ZhuAndiliba/anticode/releases")),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some("https://github.com/other/repo/releases")),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://user:pass@github.com/ZhuAndiliba/anticode/releases"
            )),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://user@github.com/ZhuAndiliba/anticode/releases"
            )),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://github.com:8443/ZhuAndiliba/anticode/releases"
            )),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.6"
            )),
            "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.6"
        );
    }

    #[test]
    fn parse_github_release_rejects_malformed_json_or_non_semver_tag() {
        assert!(parse_github_release_response("not json", "0.3.4").is_err());
        assert!(parse_github_release_response(r#"{"tag_name": "latest"}"#, "0.3.4").is_err());
        assert!(parse_github_release_response(r#"{}"#, "0.3.4").is_err());
    }

    #[test]
    fn parse_redirect_location_handles_newer_same_and_invalid_targets() {
        let newer = parse_release_tag_from_redirect_location(
            "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.5",
            "0.3.4",
        )
        .expect("should parse newer redirect");
        assert_eq!(newer.status, FallbackUpdateStatus::UpdateAvailable);
        assert_eq!(newer.latest_version.as_deref(), Some("0.3.5"));
        assert_eq!(
            newer.release_url,
            "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.5"
        );

        let same = parse_release_tag_from_redirect_location(
            "/ZhuAndiliba/anticode/releases/tag/v0.3.4",
            "0.3.4",
        )
        .expect("should parse relative redirect");
        assert_eq!(same.status, FallbackUpdateStatus::UpToDate);
        assert_eq!(same.latest_version.as_deref(), Some("0.3.4"));

        assert!(
            parse_release_tag_from_redirect_location(
                "https://github.com/ZhuAndiliba/anticode/releases",
                "0.3.4",
            )
            .is_err()
        );
    }

    #[test]
    fn update_channel_parses_case_insensitively_and_defaults_to_stable() {
        assert_eq!(UpdateChannel::parse(Some("dev")), UpdateChannel::Dev);
        assert_eq!(UpdateChannel::parse(Some("  DEV ")), UpdateChannel::Dev);
        assert_eq!(UpdateChannel::parse(Some("stable")), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::parse(Some("")), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::parse(Some("nightly")), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::parse(None), UpdateChannel::Stable);
    }

    #[test]
    fn dev_updater_endpoint_preserves_target_and_arch_placeholders() {
        let parsed = Url::parse(GITHUB_DEV_UPDATER_ENDPOINT).expect("dev endpoint must parse");
        let serialized = parsed.as_str();
        assert!(serialized.starts_with("https://github.com/ZhuAndiliba/anticode/releases/download/dev-latest/"));
        assert!(serialized.contains("%7B%7Btarget%7D%7D") || serialized.contains("{{target}}"));
        assert!(serialized.contains("%7B%7Barch%7D%7D") || serialized.contains("{{arch}}"));
    }

    #[test]
    fn pick_higher_semver_candidate_handles_dev_and_stable_promotion() {
        let pick_dev = pick_higher_semver_candidate(vec![
            (UpdateChannel::Stable, "0.4.0".to_owned(), "stable-0.4.0"),
            (UpdateChannel::Dev, "0.4.1-dev.12".to_owned(), "dev-12"),
        ]);
        assert_eq!(
            pick_dev,
            Some((UpdateChannel::Dev, "0.4.1-dev.12".to_owned(), "dev-12"))
        );

        // Once 0.4.1 stable ships, dev channel users graduate cleanly to stable
        let graduate_to_stable = pick_higher_semver_candidate(vec![
            (UpdateChannel::Dev, "0.4.1-dev.12".to_owned(), "dev-12"),
            (UpdateChannel::Stable, "0.4.1".to_owned(), "stable-0.4.1"),
        ]);
        assert_eq!(
            graduate_to_stable,
            Some((UpdateChannel::Stable, "0.4.1".to_owned(), "stable-0.4.1"))
        );

        // Equal versions prefer stable over dev
        let prefer_stable_on_tie = pick_higher_semver_candidate(vec![
            (UpdateChannel::Dev, "0.4.1".to_owned(), "dev-tie"),
            (UpdateChannel::Stable, "0.4.1".to_owned(), "stable-tie"),
        ]);
        assert_eq!(
            prefer_stable_on_tie,
            Some((UpdateChannel::Stable, "0.4.1".to_owned(), "stable-tie"))
        );

        // Numeric prerelease ordering (dev.10 > dev.2)
        let numeric_pre = pick_higher_semver_candidate(vec![
            (UpdateChannel::Dev, "0.4.1-dev.2".to_owned(), "dev-2"),
            (UpdateChannel::Dev, "0.4.1-dev.10".to_owned(), "dev-10"),
        ]);
        assert_eq!(
            numeric_pre,
            Some((UpdateChannel::Dev, "0.4.1-dev.10".to_owned(), "dev-10"))
        );
    }

    #[test]
    fn parse_github_releases_list_picks_best_for_dev_and_ignores_channel_tag() {
        let list_json = r#"[
            {
                "tag_name": "dev-latest",
                "html_url": "https://github.com/ZhuAndiliba/anticode/releases/tag/dev-latest",
                "body": "channel manifest holder",
                "draft": false,
                "prerelease": true
            },
            {
                "tag_name": "v0.4.1-dev.99",
                "html_url": "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.4.1-dev.99",
                "body": "draft should be ignored",
                "draft": true,
                "prerelease": true
            },
            {
                "tag_name": "v0.4.1-dev.12",
                "html_url": "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.4.1-dev.12",
                "body": "  dev macos-arm64 build  ",
                "draft": false,
                "prerelease": true,
                "published_at": "2026-12-25T10:00:00Z"
            },
            {
                "tag_name": "v0.4.0",
                "html_url": "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.4.0",
                "body": "stable 0.4.0",
                "draft": false,
                "prerelease": false,
                "published_at": "2026-12-24T10:00:00Z"
            }
        ]"#;

        let dev_res = parse_github_releases_list_response(list_json, "0.4.0", UpdateChannel::Dev)
            .expect("should parse list for dev");
        assert_eq!(dev_res.status, FallbackUpdateStatus::UpdateAvailable);
        assert_eq!(dev_res.latest_version.as_deref(), Some("0.4.1-dev.12"));
        assert_eq!(
            dev_res.release_url,
            "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.4.1-dev.12"
        );
        assert_eq!(dev_res.notes.as_deref(), Some("dev macos-arm64 build"));

        // Stable channel skips prereleases
        let stable_res =
            parse_github_releases_list_response(list_json, "0.4.0", UpdateChannel::Stable)
                .expect("should parse list for stable");
        assert_eq!(stable_res.status, FallbackUpdateStatus::UpToDate);
        assert_eq!(stable_res.latest_version.as_deref(), Some("0.4.0"));

        // Switching from dev back to stable does not downgrade to older stable
        let no_downgrade = parse_github_releases_list_response(
            list_json,
            "0.4.1-dev.12",
            UpdateChannel::Stable,
        )
        .expect("should parse no-downgrade");
        assert_eq!(no_downgrade.status, FallbackUpdateStatus::UpToDate);
        assert_eq!(no_downgrade.latest_version.as_deref(), Some("0.4.0"));

        // Only non-semver helper release -> UpToDate with None latest_version
        let empty_semver = r#"[{"tag_name": "dev-latest", "draft": false, "prerelease": true}]"#;
        let none_res =
            parse_github_releases_list_response(empty_semver, "0.4.0", UpdateChannel::Dev)
                .expect("should handle non-semver tags");
        assert_eq!(none_res.status, FallbackUpdateStatus::UpToDate);
        assert_eq!(none_res.latest_version, None);
    }

    #[tokio::test]
    async fn local_update_channel_persists_independently_on_disk() {
        let dir = std::env::temp_dir().join(format!("anticode-update-chan-{}", Uuid::new_v4()));
        assert_eq!(load_local_update_channel(&dir).await, None);

        let saved_dev = save_local_update_channel(&dir, UpdateChannel::Dev)
            .await
            .expect("save dev");
        assert_eq!(saved_dev, UpdateChannel::Dev);
        assert_eq!(
            load_local_update_channel(&dir).await,
            Some(UpdateChannel::Dev)
        );

        let saved_stable = save_local_update_channel(&dir, UpdateChannel::Stable)
            .await
            .expect("save stable");
        assert_eq!(saved_stable, UpdateChannel::Stable);
        assert_eq!(
            load_local_update_channel(&dir).await,
            Some(UpdateChannel::Stable)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
