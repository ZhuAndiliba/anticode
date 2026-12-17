use anyhow::{Context, Result, bail};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::time::Duration;
use url::Url;

pub const GITHUB_REPO_OWNER: &str = "ZhuAndiliba";
pub const GITHUB_REPO_NAME: &str = "antigravity-desktop";
pub const GITHUB_LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/ZhuAndiliba/antigravity-desktop/releases/latest";
pub const GITHUB_LATEST_RELEASE_URL: &str =
    "https://github.com/ZhuAndiliba/antigravity-desktop/releases/latest";
pub const GITHUB_RELEASES_URL: &str =
    "https://github.com/ZhuAndiliba/antigravity-desktop/releases";
pub const CURRENT_APP_VERSION: &str = env!("CARGO_PKG_VERSION");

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
    published_at: Option<String>,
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
    let user_agent = format!("anticode/{CURRENT_APP_VERSION}");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(user_agent.clone())
        .build()
        .context("初始化更新检查 HTTP 客户端失败")?;

    let response = client
        .get(GITHUB_LATEST_RELEASE_API)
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
    parse_github_release_response(&body, CURRENT_APP_VERSION)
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
            "html_url": "https://github.com/ZhuAndiliba/antigravity-desktop/releases/tag/v0.3.5",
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
            "https://github.com/ZhuAndiliba/antigravity-desktop/releases/tag/v0.3.5"
        );
        assert_eq!(res.notes.as_deref(), Some("修复 macOS 标题栏与检查更新问题。"));
        assert_eq!(res.published_at.as_deref(), Some("2026-12-17T10:00:00Z"));
    }

    #[test]
    fn parse_github_release_reports_up_to_date_for_same_or_older_or_draft() {
        let same_json = r#"{
            "tag_name": "v0.3.4",
            "html_url": "https://github.com/ZhuAndiliba/antigravity-desktop/releases/tag/v0.3.4",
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
            "html_url": "https://github.com/ZhuAndiliba/antigravity-desktop/releases/tag/v0.4.0",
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
            sanitize_release_url(Some("http://github.com/ZhuAndiliba/antigravity-desktop/releases")),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some("https://github.com/other/repo/releases")),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://user:pass@github.com/ZhuAndiliba/antigravity-desktop/releases"
            )),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://user@github.com/ZhuAndiliba/antigravity-desktop/releases"
            )),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://github.com:8443/ZhuAndiliba/antigravity-desktop/releases"
            )),
            GITHUB_RELEASES_URL
        );
        assert_eq!(
            sanitize_release_url(Some(
                "https://github.com/ZhuAndiliba/antigravity-desktop/releases/tag/v0.3.6"
            )),
            "https://github.com/ZhuAndiliba/antigravity-desktop/releases/tag/v0.3.6"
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
            "https://github.com/ZhuAndiliba/antigravity-desktop/releases/tag/v0.3.5",
            "0.3.4",
        )
        .expect("should parse newer redirect");
        assert_eq!(newer.status, FallbackUpdateStatus::UpdateAvailable);
        assert_eq!(newer.latest_version.as_deref(), Some("0.3.5"));
        assert_eq!(
            newer.release_url,
            "https://github.com/ZhuAndiliba/antigravity-desktop/releases/tag/v0.3.5"
        );

        let same = parse_release_tag_from_redirect_location(
            "/ZhuAndiliba/antigravity-desktop/releases/tag/v0.3.4",
            "0.3.4",
        )
        .expect("should parse relative redirect");
        assert_eq!(same.status, FallbackUpdateStatus::UpToDate);
        assert_eq!(same.latest_version.as_deref(), Some("0.3.4"));

        assert!(
            parse_release_tag_from_redirect_location(
                "https://github.com/ZhuAndiliba/antigravity-desktop/releases",
                "0.3.4",
            )
            .is_err()
        );
    }
}
