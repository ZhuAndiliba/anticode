use crate::{
    files::{normalize_project_root, run_remote_shell, validate_relative_path},
    ssh::{ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::time::timeout;

const GIT_READ_TIMEOUT: Duration = Duration::from_secs(20);
const GIT_NET_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const BINARY_DIFF_PLACEHOLDER: &str = "[二进制文件，暂不支持文本差异预览]";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileEntry {
    pub path: String,
    pub status: String,
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusSummary {
    pub is_repo: bool,
    pub branch: String,
    pub ahead: usize,
    pub behind: usize,
    pub additions: usize,
    pub deletions: usize,
    pub staged: Vec<GitFileEntry>,
    pub unstaged: Vec<GitFileEntry>,
    pub untracked: Vec<GitFileEntry>,
}

impl GitStatusSummary {
    fn non_repo() -> Self {
        Self {
            is_repo: false,
            branch: String::new(),
            ahead: 0,
            behind: 0,
            additions: 0,
            deletions: 0,
            staged: Vec::new(),
            unstaged: Vec::new(),
            untracked: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiff {
    pub path: String,
    pub original_content: String,
    pub modified_content: String,
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchInfo {
    pub name: String,
    pub current: bool,
    pub upstream: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub hash: String,
    pub summary: String,
}

pub(crate) fn validate_git_path(path: &str) -> Result<String> {
    ensure!(
        !path.is_empty() && !path.starts_with('/') && !path.contains('\\'),
        "Invalid relative Git path."
    );
    validate_relative_path(path).context("Invalid relative Git path.")
}

pub(crate) fn validate_git_branch_name(branch: &str) -> Result<String> {
    let trimmed = branch.trim();
    ensure!(
        !trimmed.is_empty() && trimmed.len() <= 255,
        "Invalid Git branch name."
    );
    ensure!(
        !trimmed.starts_with('-')
            && !trimmed.starts_with('/')
            && !trimmed.ends_with('/')
            && !trimmed.ends_with('.')
            && !trimmed.ends_with(".lock")
            && !trimmed.contains("..")
            && !trimmed.contains("//")
            && !trimmed.contains("@{")
            && trimmed != "@",
        "Invalid Git branch name."
    );
    ensure!(
        !trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        }),
        "Invalid Git branch name."
    );
    Ok(trimmed.to_owned())
}

async fn run_git(
    target: &ResolvedTarget,
    project_root: &str,
    args: &[&str],
    limit: Duration,
) -> Result<(u32, String, String)> {
    match &target.transport {
        TargetTransport::Local => {
            let mut cmd = hidden_command("git");
            cmd.current_dir(project_root)
                .env("GIT_TERMINAL_PROMPT", "0")
                .args(args)
                .stdin(Stdio::null())
                .kill_on_drop(true);
            let output = timeout(limit, cmd.output())
                .await
                .context("Timed out executing git command")?
                .context("Launching git executable")?;
            Ok((
                output.status.code().unwrap_or(1) as u32,
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
            ))
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
if [ ! -d "$1" ]; then
  echo "Project directory does not exist" >&2
  exit 128
fi
cd -- "$1" || exit 128
shift
GIT_TERMINAL_PROMPT=0 exec git "$@"
"#;
            let mut all_args = Vec::with_capacity(args.len() + 1);
            all_args.push(project_root);
            all_args.extend_from_slice(args);
            run_remote_shell(&target.transport, script, &all_args, None, limit).await
        }
    }
}

async fn run_git_bytes_local(
    project_root: &str,
    args: &[&str],
    limit: Duration,
) -> Result<(u32, Vec<u8>, String)> {
    let mut cmd = hidden_command("git");
    cmd.current_dir(project_root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let output = timeout(limit, cmd.output())
        .await
        .context("Timed out executing git command")?
        .context("Launching git executable")?;
    Ok((
        output.status.code().unwrap_or(1) as u32,
        output.stdout,
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

fn format_git_error(action: &str, stderr: &str, stdout: &str) -> anyhow::Error {
    let detail = stderr.trim();
    let fallback = stdout.trim();
    if !detail.is_empty() {
        anyhow::anyhow!("Git {action} failed: {detail}")
    } else if !fallback.is_empty() {
        anyhow::anyhow!("Git {action} failed: {fallback}")
    } else {
        anyhow::anyhow!("Git {action} failed.")
    }
}

fn is_not_git_repo_error(stderr: &str) -> bool {
    let low = stderr.to_ascii_lowercase();
    low.contains("not a git repository") || low.contains("must be run in a work tree")
}

pub(crate) fn normalize_numstat_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if let (Some(open), Some(close)) = (trimmed.find('{'), trimmed.find('}'))
        && open < close
    {
        let inside = &trimmed[open + 1..close];
        if let Some((_, rhs)) = inside.split_once(" => ") {
            let prefix = &trimmed[..open];
            let suffix = &trimmed[close + 1..];
            let joined = format!("{prefix}{rhs}{suffix}");
            return joined.replace("//", "/");
        }
    }
    if let Some((_, rhs)) = trimmed.split_once(" => ") {
        return rhs.trim().to_owned();
    }
    trimmed.to_owned()
}

pub(crate) fn parse_numstat(output: &str) -> HashMap<String, (usize, usize)> {
    let mut stats = HashMap::new();
    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        let mut parts = line.splitn(3, '\t');
        let (Some(add_s), Some(del_s), Some(path_s)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let additions = add_s.trim().parse::<usize>().unwrap_or(0);
        let deletions = del_s.trim().parse::<usize>().unwrap_or(0);
        let path = normalize_numstat_path(path_s);
        if !path.is_empty() {
            let entry = stats.entry(path).or_insert((0usize, 0usize));
            entry.0 = entry.0.saturating_add(additions);
            entry.1 = entry.1.saturating_add(deletions);
        }
    }
    stats
}

fn normalize_status_code(ch: char) -> String {
    match ch {
        'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' => ch.to_string(),
        _ => "M".to_owned(),
    }
}

pub(crate) fn parse_porcelain_v2(
    porcelain: &str,
    staged_numstat: &HashMap<String, (usize, usize)>,
    unstaged_numstat: &HashMap<String, (usize, usize)>,
) -> GitStatusSummary {
    let mut branch = String::new();
    let mut oid = String::new();
    let mut ahead = 0usize;
    let mut behind = 0usize;
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();

    for raw_line in porcelain.lines() {
        let line = raw_line.trim_end_matches('\r');
        if let Some(val) = line.strip_prefix("# branch.head ") {
            branch = val.trim().to_owned();
        } else if let Some(val) = line.strip_prefix("# branch.oid ") {
            oid = val.trim().to_owned();
        } else if let Some(val) = line.strip_prefix("# branch.ab ") {
            for token in val.split_whitespace() {
                if let Some(a) = token.strip_prefix('+') {
                    ahead = a.parse::<usize>().unwrap_or(0);
                } else if let Some(b) = token.strip_prefix('-') {
                    behind = b.parse::<usize>().unwrap_or(0);
                }
            }
        } else if line.starts_with("1 ") {
            let parts: Vec<&str> = line.splitn(9, ' ').collect();
            if parts.len() == 9 {
                let mut xy = parts[1].chars();
                let x = xy.next().unwrap_or('.');
                let y = xy.next().unwrap_or('.');
                let path = parts[8].to_owned();
                if x != '.' {
                    let (additions, deletions) =
                        staged_numstat.get(&path).copied().unwrap_or((0, 0));
                    staged.push(GitFileEntry {
                        path: path.clone(),
                        status: normalize_status_code(x),
                        additions,
                        deletions,
                    });
                }
                if y != '.' {
                    let (additions, deletions) =
                        unstaged_numstat.get(&path).copied().unwrap_or((0, 0));
                    unstaged.push(GitFileEntry {
                        path,
                        status: normalize_status_code(y),
                        additions,
                        deletions,
                    });
                }
            }
        } else if line.starts_with("2 ") {
            let parts: Vec<&str> = line.splitn(10, ' ').collect();
            if parts.len() == 10 {
                let mut xy = parts[1].chars();
                let x = xy.next().unwrap_or('.');
                let y = xy.next().unwrap_or('.');
                let path = parts[9]
                    .split('\t')
                    .next()
                    .unwrap_or_default()
                    .to_owned();
                if !path.is_empty() {
                    if x != '.' {
                        let (additions, deletions) =
                            staged_numstat.get(&path).copied().unwrap_or((0, 0));
                        staged.push(GitFileEntry {
                            path: path.clone(),
                            status: normalize_status_code(x),
                            additions,
                            deletions,
                        });
                    }
                    if y != '.' {
                        let (additions, deletions) =
                            unstaged_numstat.get(&path).copied().unwrap_or((0, 0));
                        unstaged.push(GitFileEntry {
                            path,
                            status: normalize_status_code(y),
                            additions,
                            deletions,
                        });
                    }
                }
            }
        } else if line.starts_with("u ") {
            let parts: Vec<&str> = line.splitn(11, ' ').collect();
            if parts.len() == 11 {
                let path = parts[10].to_owned();
                let (additions, deletions) =
                    unstaged_numstat.get(&path).copied().unwrap_or((0, 0));
                unstaged.push(GitFileEntry {
                    path,
                    status: "U".to_owned(),
                    additions,
                    deletions,
                });
            }
        } else if let Some(path) = line.strip_prefix("? ")
            && !path.is_empty()
        {
            untracked.push(GitFileEntry {
                path: path.to_owned(),
                status: "?".to_owned(),
                additions: 0,
                deletions: 0,
            });
        }
    }

    if branch == "(detached)" && !oid.is_empty() && oid != "(initial)" {
        let short: String = oid.chars().take(7).collect();
        branch = format!("HEAD ({short})");
    }

    let additions = staged
        .iter()
        .chain(unstaged.iter())
        .map(|e| e.additions)
        .sum();
    let deletions = staged
        .iter()
        .chain(unstaged.iter())
        .map(|e| e.deletions)
        .sum();

    GitStatusSummary {
        is_repo: true,
        branch,
        ahead,
        behind,
        additions,
        deletions,
        staged,
        unstaged,
        untracked,
    }
}

pub async fn status_summary(target: &ResolvedTarget, project: &str) -> Result<GitStatusSummary> {
    let project_root = normalize_project_root(project)?;

    match &target.transport {
        TargetTransport::Local => {
            if !Path::new(&project_root).is_dir() {
                return Ok(GitStatusSummary::non_repo());
            }
            let (status_res, staged_res, unstaged_res) = tokio::join!(
                run_git(
                    target,
                    &project_root,
                    &[
                        "-c",
                        "core.quotepath=false",
                        "--no-optional-locks",
                        "status",
                        "--porcelain=v2",
                        "--branch",
                        "-uall",
                    ],
                    GIT_READ_TIMEOUT,
                ),
                run_git(
                    target,
                    &project_root,
                    &[
                        "-c",
                        "core.quotepath=false",
                        "--no-optional-locks",
                        "diff",
                        "--cached",
                        "--numstat",
                    ],
                    GIT_READ_TIMEOUT,
                ),
                run_git(
                    target,
                    &project_root,
                    &[
                        "-c",
                        "core.quotepath=false",
                        "--no-optional-locks",
                        "diff",
                        "--numstat",
                    ],
                    GIT_READ_TIMEOUT,
                ),
            );
            let (code, stdout, stderr) = status_res?;
            if code != 0 {
                if is_not_git_repo_error(&stderr) || code == 128 {
                    return Ok(GitStatusSummary::non_repo());
                }
                return Err(format_git_error("status", &stderr, &stdout));
            }
            let staged_stats = staged_res
                .ok()
                .filter(|(c, _, _)| *c == 0)
                .map(|(_, out, _)| parse_numstat(&out))
                .unwrap_or_default();
            let unstaged_stats = unstaged_res
                .ok()
                .filter(|(c, _, _)| *c == 0)
                .map(|(_, out, _)| parse_numstat(&out))
                .unwrap_or_default();
            Ok(parse_porcelain_v2(&stdout, &staged_stats, &unstaged_stats))
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
if [ ! -d "$1" ]; then
  exit 128
fi
cd -- "$1" || exit 128
if ! GIT_TERMINAL_PROMPT=0 git --no-optional-locks rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  exit 128
fi
GIT_TERMINAL_PROMPT=0 git -c core.quotepath=false --no-optional-locks status --porcelain=v2 --branch -uall || exit 1
printf '===AGD_GIT_STAGED_NUMSTAT===\n'
GIT_TERMINAL_PROMPT=0 git -c core.quotepath=false --no-optional-locks diff --cached --numstat || true
printf '===AGD_GIT_UNSTAGED_NUMSTAT===\n'
GIT_TERMINAL_PROMPT=0 git -c core.quotepath=false --no-optional-locks diff --numstat || true
"#;
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&project_root],
                None,
                GIT_READ_TIMEOUT,
            )
            .await?;
            if code == 128 || is_not_git_repo_error(&stderr) {
                return Ok(GitStatusSummary::non_repo());
            }
            if code != 0 {
                return Err(format_git_error("status", &stderr, &stdout));
            }
            let (porcelain, rest) = stdout
                .split_once("===AGD_GIT_STAGED_NUMSTAT===\n")
                .unwrap_or((&stdout, ""));
            let (staged_raw, unstaged_raw) = rest
                .split_once("===AGD_GIT_UNSTAGED_NUMSTAT===\n")
                .unwrap_or((rest, ""));
            let staged_stats = parse_numstat(staged_raw);
            let unstaged_stats = parse_numstat(unstaged_raw);
            Ok(parse_porcelain_v2(porcelain, &staged_stats, &unstaged_stats))
        }
    }
}

fn decode_diff_bytes(bytes: &[u8]) -> Result<String> {
    ensure!(bytes.len() <= MAX_DIFF_BYTES, "File is too large to diff.");
    if bytes.contains(&0) {
        return Ok(BINARY_DIFF_PLACEHOLDER.to_owned());
    }
    Ok(String::from_utf8_lossy(bytes).into_owned())
}

fn decode_b64_diff_section(raw: &str) -> Result<String> {
    let compact: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return Ok(String::new());
    }
    let bytes = STANDARD
        .decode(&compact)
        .context("Decoding base64 diff content")?;
    decode_diff_bytes(&bytes)
}

fn read_local_worktree_file(project_root: &str, rel_path: &str) -> Result<String> {
    let root = Path::new(project_root);
    let canonical_root = std::fs::canonicalize(root)
        .with_context(|| format!("Resolving project directory {}", root.display()))?;
    let mut full = PathBuf::from(root);
    for seg in rel_path.split('/') {
        full.push(seg);
    }
    let Ok(meta) = std::fs::symlink_metadata(&full) else {
        return Ok(String::new());
    };
    if !meta.is_file() {
        return Ok(String::new());
    }
    ensure!(meta.len() <= MAX_DIFF_BYTES as u64, "File is too large to diff.");
    let canonical_file = std::fs::canonicalize(&full)?;
    ensure!(
        canonical_file.starts_with(&canonical_root),
        "Invalid relative Git path."
    );
    let bytes = std::fs::read(&canonical_file)?;
    decode_diff_bytes(&bytes)
}

pub async fn file_diff(
    target: &ResolvedTarget,
    project: &str,
    path: &str,
    staged: bool,
) -> Result<GitFileDiff> {
    let project_root = normalize_project_root(project)?;
    let rel_path = validate_git_path(path)?;

    match &target.transport {
        TargetTransport::Local => {
            let head_spec = format!("HEAD:{rel_path}");
            let index_spec = format!(":{rel_path}");
            let (original_content, modified_content, numstat_out) = if staged {
                let head_args = ["--no-optional-locks", "show", head_spec.as_str()];
                let index_args = ["--no-optional-locks", "show", index_spec.as_str()];
                let stat_args = [
                    "-c",
                    "core.quotepath=false",
                    "--no-optional-locks",
                    "diff",
                    "--cached",
                    "--numstat",
                    "--",
                    rel_path.as_str(),
                ];
                let (orig_res, mod_res, stat_res) = tokio::join!(
                    run_git_bytes_local(&project_root, &head_args, GIT_READ_TIMEOUT),
                    run_git_bytes_local(&project_root, &index_args, GIT_READ_TIMEOUT),
                    run_git(target, &project_root, &stat_args, GIT_READ_TIMEOUT),
                );
                let orig = match orig_res? {
                    (0, bytes, _) => decode_diff_bytes(&bytes)?,
                    _ => String::new(),
                };
                let modi = match mod_res? {
                    (0, bytes, _) => decode_diff_bytes(&bytes)?,
                    _ => String::new(),
                };
                let stat = stat_res
                    .ok()
                    .filter(|(c, _, _)| *c == 0)
                    .map(|(_, s, _)| s)
                    .unwrap_or_default();
                (orig, modi, stat)
            } else {
                let root_clone = project_root.clone();
                let rel_clone = rel_path.clone();
                let index_args = ["--no-optional-locks", "show", index_spec.as_str()];
                let stat_args = [
                    "-c",
                    "core.quotepath=false",
                    "--no-optional-locks",
                    "diff",
                    "--numstat",
                    "--",
                    rel_path.as_str(),
                ];
                let (orig_res, worktree_res, stat_res) = tokio::join!(
                    run_git_bytes_local(&project_root, &index_args, GIT_READ_TIMEOUT),
                    tokio::task::spawn_blocking(move || {
                        read_local_worktree_file(&root_clone, &rel_clone)
                    }),
                    run_git(target, &project_root, &stat_args, GIT_READ_TIMEOUT),
                );
                let orig = match orig_res? {
                    (0, bytes, _) => decode_diff_bytes(&bytes)?,
                    _ => String::new(),
                };
                let modi = worktree_res.context("Reading worktree file panicked")??;
                let stat = stat_res
                    .ok()
                    .filter(|(c, _, _)| *c == 0)
                    .map(|(_, s, _)| s)
                    .unwrap_or_default();
                (orig, modi, stat)
            };

            let stats = parse_numstat(&numstat_out);
            let (mut additions, deletions) = stats
                .get(&rel_path)
                .copied()
                .or_else(|| stats.values().next().copied())
                .unwrap_or((0, 0));
            if !staged
                && additions == 0
                && deletions == 0
                && original_content.is_empty()
                && !modified_content.is_empty()
                && modified_content != BINARY_DIFF_PLACEHOLDER
            {
                additions = modified_content.lines().count();
            }

            Ok(GitFileDiff {
                path: rel_path,
                original_content,
                modified_content,
                additions,
                deletions,
            })
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
if [ ! -d "$1" ]; then
  echo "Project directory does not exist" >&2
  exit 128
fi
cd -- "$1" || exit 128
ROOT=$(pwd -P) || exit 128
REL="$2"
STAGED="$3"
MAX_BYTES="$4"
WORKTREE_FILE=
if [ "$STAGED" != "1" ] && [ -f "$REL" ] && [ ! -L "$REL" ]; then
  WORKTREE_FILE=$(realpath -e -- "$REL") || exit 128
  case "$WORKTREE_FILE" in
    "${ROOT%/}/"*) ;;
    *) echo "Invalid relative Git path." >&2; exit 128 ;;
  esac
fi
printf '===AGD_DIFF_ORIG===\n'
if [ "$STAGED" = "1" ]; then
  GIT_TERMINAL_PROMPT=0 git --no-optional-locks show "HEAD:$REL" 2>/dev/null | head -c "$((MAX_BYTES + 1))" | base64 || true
else
  GIT_TERMINAL_PROMPT=0 git --no-optional-locks show ":$REL" 2>/dev/null | head -c "$((MAX_BYTES + 1))" | base64 || true
fi
printf '\n===AGD_DIFF_MOD===\n'
if [ "$STAGED" = "1" ]; then
  GIT_TERMINAL_PROMPT=0 git --no-optional-locks show ":$REL" 2>/dev/null | head -c "$((MAX_BYTES + 1))" | base64 || true
else
  if [ -n "$WORKTREE_FILE" ]; then
    head -c "$((MAX_BYTES + 1))" < "$WORKTREE_FILE" | base64 || true
  fi
fi
printf '\n===AGD_DIFF_STAT===\n'
if [ "$STAGED" = "1" ]; then
  GIT_TERMINAL_PROMPT=0 git -c core.quotepath=false --no-optional-locks diff --cached --numstat -- "$REL" || true
else
  GIT_TERMINAL_PROMPT=0 git -c core.quotepath=false --no-optional-locks diff --numstat -- "$REL" || true
fi
"#;
            let staged_flag = if staged { "1" } else { "0" };
            let max_str = MAX_DIFF_BYTES.to_string();
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&project_root, &rel_path, staged_flag, &max_str],
                None,
                GIT_READ_TIMEOUT,
            )
            .await?;
            if code != 0 {
                return Err(format_git_error("diff", &stderr, &stdout));
            }
            let after_orig = stdout
                .strip_prefix("===AGD_DIFF_ORIG===\n")
                .unwrap_or(&stdout);
            let (orig_b64, rest) = after_orig
                .split_once("\n===AGD_DIFF_MOD===\n")
                .unwrap_or((after_orig, ""));
            let (mod_b64, stat_raw) = rest
                .split_once("\n===AGD_DIFF_STAT===\n")
                .unwrap_or((rest, ""));
            let original_content = decode_b64_diff_section(orig_b64)?;
            let modified_content = decode_b64_diff_section(mod_b64)?;
            let stats = parse_numstat(stat_raw);
            let (mut additions, deletions) = stats
                .get(&rel_path)
                .copied()
                .or_else(|| stats.values().next().copied())
                .unwrap_or((0, 0));
            if !staged
                && additions == 0
                && deletions == 0
                && original_content.is_empty()
                && !modified_content.is_empty()
                && modified_content != BINARY_DIFF_PLACEHOLDER
            {
                additions = modified_content.lines().count();
            }
            Ok(GitFileDiff {
                path: rel_path,
                original_content,
                modified_content,
                additions,
                deletions,
            })
        }
    }
}

pub async fn stage(target: &ResolvedTarget, project: &str, paths: &[String]) -> Result<()> {
    let project_root = normalize_project_root(project)?;
    let validated: Vec<String> = paths
        .iter()
        .map(|p| validate_git_path(p))
        .collect::<Result<Vec<_>>>()?;

    let mut args = vec!["add"];
    if validated.is_empty() {
        args.push("-A");
    } else {
        args.push("--");
        for p in &validated {
            args.push(p.as_str());
        }
    }
    let (code, stdout, stderr) = run_git(target, &project_root, &args, GIT_READ_TIMEOUT).await?;
    if code != 0 {
        return Err(format_git_error("stage", &stderr, &stdout));
    }
    Ok(())
}

pub async fn unstage(target: &ResolvedTarget, project: &str, paths: &[String]) -> Result<()> {
    let project_root = normalize_project_root(project)?;
    let validated: Vec<String> = paths
        .iter()
        .map(|p| validate_git_path(p))
        .collect::<Result<Vec<_>>>()?;

    let mut args = vec!["reset", "HEAD"];
    if !validated.is_empty() {
        args.push("--");
        for p in &validated {
            args.push(p.as_str());
        }
    }
    let (code, stdout, stderr) = run_git(target, &project_root, &args, GIT_READ_TIMEOUT).await?;
    if code == 0 {
        return Ok(());
    }

    // Handle unborn HEAD (initial repository with no commits yet)
    let low_err = stderr.to_ascii_lowercase();
    if low_err.contains("ambiguous argument 'head'")
        || low_err.contains("failed to resolve 'head'")
        || low_err.contains("unknown revision")
    {
        let mut fallback = vec!["rm", "--cached"];
        if validated.is_empty() {
            fallback.extend(["-r", "--", "."]);
        } else {
            fallback.push("--");
            for p in &validated {
                fallback.push(p.as_str());
            }
        }
        let (fc, fstdout, fstderr) =
            run_git(target, &project_root, &fallback, GIT_READ_TIMEOUT).await?;
        if fc == 0 {
            return Ok(());
        }
        return Err(format_git_error("unstage", &fstderr, &fstdout));
    }

    Err(format_git_error("unstage", &stderr, &stdout))
}

pub async fn discard_file(
    target: &ResolvedTarget,
    project: &str,
    path: &str,
    untracked: bool,
) -> Result<()> {
    let project_root = normalize_project_root(project)?;
    let rel_path = validate_git_path(path)?;

    let args: [&str; 4] = if untracked {
        ["clean", "-f", "--", &rel_path]
    } else {
        ["checkout", "--", &rel_path, ""]
    };
    let slice = if untracked { &args[..4] } else { &args[..3] };
    let (code, stdout, stderr) = run_git(target, &project_root, slice, GIT_READ_TIMEOUT).await?;
    if code != 0 {
        return Err(format_git_error("discard", &stderr, &stdout));
    }
    Ok(())
}

pub async fn commit(
    target: &ResolvedTarget,
    project: &str,
    message: &str,
) -> Result<GitCommitResult> {
    let project_root = normalize_project_root(project)?;
    let trimmed = message.trim();
    ensure!(!trimmed.is_empty(), "Commit message cannot be empty.");
    ensure!(!trimmed.contains('\0'), "Invalid commit message.");

    let (code, stdout, stderr) = run_git(
        target,
        &project_root,
        &["commit", "-m", trimmed],
        GIT_READ_TIMEOUT,
    )
    .await?;
    if code != 0 {
        return Err(format_git_error("commit", &stderr, &stdout));
    }

    let (log_code, log_out, _) = run_git(
        target,
        &project_root,
        &["--no-optional-locks", "log", "-1", "--format=%h%n%s"],
        GIT_READ_TIMEOUT,
    )
    .await?;
    if log_code == 0 {
        let mut lines = log_out.lines();
        let hash = lines.next().unwrap_or_default().trim().to_owned();
        let summary = lines
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| trimmed.lines().next().unwrap_or(trimmed))
            .to_owned();
        return Ok(GitCommitResult { hash, summary });
    }

    Ok(GitCommitResult {
        hash: String::new(),
        summary: trimmed.lines().next().unwrap_or(trimmed).to_owned(),
    })
}

pub(crate) fn parse_branches_output(output: &str) -> Vec<GitBranchInfo> {
    let mut list = Vec::new();
    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split('\t');
        let head_marker = parts.next().unwrap_or_default().trim();
        let name = parts.next().unwrap_or_default().trim();
        let upstream = parts
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if name.is_empty() {
            continue;
        }
        list.push(GitBranchInfo {
            name: name.to_owned(),
            current: head_marker == "*",
            upstream,
        });
    }
    list.sort_by(|a, b| b.current.cmp(&a.current).then_with(|| a.name.cmp(&b.name)));
    list
}

pub async fn branches(target: &ResolvedTarget, project: &str) -> Result<Vec<GitBranchInfo>> {
    let project_root = normalize_project_root(project)?;
    let (code, stdout, stderr) = run_git(
        target,
        &project_root,
        &[
            "--no-optional-locks",
            "for-each-ref",
            "--format=%(HEAD)%09%(refname:short)%09%(upstream:short)",
            "refs/heads",
        ],
        GIT_READ_TIMEOUT,
    )
    .await?;
    if code != 0 {
        if is_not_git_repo_error(&stderr) || code == 128 {
            return Ok(Vec::new());
        }
        return Err(format_git_error("branches", &stderr, &stdout));
    }
    Ok(parse_branches_output(&stdout))
}

pub async fn checkout(
    target: &ResolvedTarget,
    project: &str,
    branch: &str,
    create: bool,
) -> Result<()> {
    let project_root = normalize_project_root(project)?;
    let branch_name = validate_git_branch_name(branch)?;

    let args: Vec<&str> = if create {
        vec!["checkout", "-b", &branch_name]
    } else {
        vec!["checkout", &branch_name]
    };
    let (code, stdout, stderr) = run_git(target, &project_root, &args, GIT_READ_TIMEOUT).await?;
    if code != 0 {
        return Err(format_git_error("checkout", &stderr, &stdout));
    }
    Ok(())
}

pub async fn push(target: &ResolvedTarget, project: &str) -> Result<String> {
    let project_root = normalize_project_root(project)?;
    let (code, stdout, stderr) =
        run_git(target, &project_root, &["push"], GIT_NET_TIMEOUT).await?;
    if code != 0 {
        return Err(format_git_error("push", &stderr, &stdout));
    }
    let combined = [stdout.trim(), stderr.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(if combined.is_empty() {
        "Push completed.".to_owned()
    } else {
        combined
    })
}

pub async fn pull(target: &ResolvedTarget, project: &str) -> Result<String> {
    let project_root = normalize_project_root(project)?;
    let (code, stdout, stderr) =
        run_git(target, &project_root, &["pull"], GIT_NET_TIMEOUT).await?;
    if code != 0 {
        return Err(format_git_error("pull", &stderr, &stdout));
    }
    let combined = [stdout.trim(), stderr.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Ok(if combined.is_empty() {
        "Pull completed.".to_owned()
    } else {
        combined
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh;

    #[test]
    fn validates_git_paths_and_branch_names() {
        assert_eq!(validate_git_path("src/main.rs").unwrap(), "src/main.rs");
        assert_eq!(
            validate_git_path("dir with spaces/file.txt").unwrap(),
            "dir with spaces/file.txt"
        );
        for bad in [
            "",
            "/etc/passwd",
            "../secret",
            "src/../secret",
            r"src\main.rs",
            "foo\nbar",
        ] {
            assert!(validate_git_path(bad).is_err(), "{bad:?}");
        }

        assert_eq!(validate_git_branch_name("feat/ide-git").unwrap(), "feat/ide-git");
        for bad_branch in [
            "",
            "-b",
            "feat..bad",
            "feat//bad",
            "bad.lock",
            "bad name",
            "bad@{0}",
            "bad~1",
            "bad^2",
        ] {
            assert!(
                validate_git_branch_name(bad_branch).is_err(),
                "{bad_branch:?}"
            );
        }
    }

    #[test]
    fn parses_numstat_including_renames_and_binaries() {
        let raw = concat!(
            "12\t3\tsrc/main.rs\n",
            "-\t-\tassets/logo.png\n",
            "4\t1\tsrc/{old.rs => new.rs}\n",
            "2\t0\ta.txt => b.txt\n",
        );
        let parsed = parse_numstat(raw);
        assert_eq!(parsed.get("src/main.rs"), Some(&(12, 3)));
        assert_eq!(parsed.get("assets/logo.png"), Some(&(0, 0)));
        assert_eq!(parsed.get("src/new.rs"), Some(&(4, 1)));
        assert_eq!(parsed.get("b.txt"), Some(&(2, 0)));
    }

    #[test]
    fn parses_porcelain_v2_status_and_aggregates_stats() {
        let porcelain = concat!(
            "# branch.oid 0123456789abcdef0123456789abcdef01234567\n",
            "# branch.head feat/workbench\n",
            "# branch.ab +3 -1\n",
            "1 MM N... 100644 100644 100644 aaa bbb src/my file.rs\n",
            "1 A. N... 000000 100644 100644 000 ccc src/added.rs\n",
            "2 R. N... 100644 100644 100644 ddd eee R100 src/new.rs\tsrc/old.rs\n",
            "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.txt\n",
            "? notes/todo list.md\n",
        );
        let staged_stats = parse_numstat("5\t2\tsrc/my file.rs\n10\t0\tsrc/added.rs\n1\t1\tsrc/{old.rs => new.rs}\n");
        let unstaged_stats = parse_numstat("7\t4\tsrc/my file.rs\n2\t0\tconflict.txt\n");

        let summary = parse_porcelain_v2(porcelain, &staged_stats, &unstaged_stats);
        assert!(summary.is_repo);
        assert_eq!(summary.branch, "feat/workbench");
        assert_eq!(summary.ahead, 3);
        assert_eq!(summary.behind, 1);
        assert_eq!(summary.staged.len(), 3);
        assert_eq!(summary.unstaged.len(), 2);
        assert_eq!(summary.untracked.len(), 1);
        assert_eq!(summary.untracked[0].path, "notes/todo list.md");
        assert_eq!(summary.staged[2].path, "src/new.rs");
        assert_eq!(summary.staged[2].status, "R");
        assert_eq!(summary.staged[2].additions, 1);
        assert_eq!(summary.additions, 25);
        assert_eq!(summary.deletions, 7);

        // Detached HEAD uses short oid
        let detached = "# branch.oid deadbeef123456\n# branch.head (detached)\n";
        let detached_summary = parse_porcelain_v2(detached, &HashMap::new(), &HashMap::new());
        assert_eq!(detached_summary.branch, "HEAD (deadbee)");
    }

    #[test]
    fn parses_branches_with_current_first() {
        let raw = " \talpha\torigin/alpha\n*\tmain\torigin/main\n \tdev\t\n";
        let list = parse_branches_output(raw);
        assert_eq!(
            list,
            vec![
                GitBranchInfo {
                    name: "main".into(),
                    current: true,
                    upstream: Some("origin/main".into()),
                },
                GitBranchInfo {
                    name: "alpha".into(),
                    current: false,
                    upstream: Some("origin/alpha".into()),
                },
                GitBranchInfo {
                    name: "dev".into(),
                    current: false,
                    upstream: None,
                },
            ]
        );
    }

    #[tokio::test]
    async fn end_to_end_local_git_workflow() {
        let dir = std::env::temp_dir().join(format!("agd-git-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = ResolvedTarget {
            host: ssh::local_host(),
            transport: TargetTransport::Local,
        };
        let project = dir.to_string_lossy().into_owned();

        // Non-repo returns is_repo = false gracefully
        let non_repo = status_summary(&target, &project).await.unwrap();
        assert!(!non_repo.is_repo);

        // Initialize repo with local user config
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.email", "test@example.com"],
            vec!["config", "user.name", "Test User"],
        ] {
            let (code, _, err) = run_git(&target, &project, &args, GIT_READ_TIMEOUT)
                .await
                .unwrap();
            assert_eq!(code, 0, "git {args:?} failed: {err}");
        }

        std::fs::write(dir.join("hello.txt"), "line 1\nline 2\n").unwrap();
        let st1 = status_summary(&target, &project).await.unwrap();
        assert!(st1.is_repo);
        assert_eq!(st1.untracked.len(), 1);
        assert_eq!(st1.untracked[0].path, "hello.txt");

        // Untracked diff shows full file as additions
        let untracked_diff = file_diff(&target, &project, "hello.txt", false)
            .await
            .unwrap();
        assert_eq!(untracked_diff.original_content, "");
        assert_eq!(untracked_diff.modified_content, "line 1\nline 2\n");
        assert_eq!(untracked_diff.additions, 2);

        // Stage, unstage (unborn HEAD), then stage and commit
        stage(&target, &project, &["hello.txt".into()])
            .await
            .unwrap();
        let st_staged = status_summary(&target, &project).await.unwrap();
        assert_eq!(st_staged.staged.len(), 1);
        unstage(&target, &project, &["hello.txt".into()])
            .await
            .unwrap();
        let st_unstaged = status_summary(&target, &project).await.unwrap();
        assert!(st_unstaged.staged.is_empty());
        assert_eq!(st_unstaged.untracked.len(), 1);

        stage(&target, &project, &[]).await.unwrap();
        let commit_res = commit(&target, &project, "initial commit").await.unwrap();
        assert!(!commit_res.hash.is_empty());
        assert_eq!(commit_res.summary, "initial commit");

        // Modify file, diff, then discard
        std::fs::write(dir.join("hello.txt"), "line 1\nline 2 edited\nline 3\n").unwrap();
        let diff = file_diff(&target, &project, "hello.txt", false)
            .await
            .unwrap();
        assert_eq!(diff.original_content, "line 1\nline 2\n");
        assert_eq!(diff.modified_content, "line 1\nline 2 edited\nline 3\n");
        assert_eq!(diff.additions, 2);
        assert_eq!(diff.deletions, 1);

        discard_file(&target, &project, "hello.txt", false)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("hello.txt")).unwrap(),
            "line 1\nline 2\n"
        );

        // Staged diff on a tracked file + camelCase serialization check
        std::fs::write(dir.join("hello.txt"), "line 1\nline 2 staged\n").unwrap();
        stage(&target, &project, &["hello.txt".into()])
            .await
            .unwrap();
        let staged_diff = file_diff(&target, &project, "hello.txt", true)
            .await
            .unwrap();
        assert_eq!(staged_diff.original_content, "line 1\nline 2\n");
        assert_eq!(staged_diff.modified_content, "line 1\nline 2 staged\n");
        let diff_json = serde_json::to_value(&staged_diff).unwrap();
        assert!(diff_json.get("originalContent").is_some());
        assert!(diff_json.get("modifiedContent").is_some());
        unstage(&target, &project, &["hello.txt".into()])
            .await
            .unwrap();
        discard_file(&target, &project, "hello.txt", false)
            .await
            .unwrap();

        // Discard untracked file cleanly
        std::fs::write(dir.join("temp_untracked.txt"), "scratch\n").unwrap();
        discard_file(&target, &project, "temp_untracked.txt", true)
            .await
            .unwrap();
        assert!(!dir.join("temp_untracked.txt").exists());

        // Create and switch branch
        checkout(&target, &project, "feat/test", true)
            .await
            .unwrap();
        let list = branches(&target, &project).await.unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].current && list[0].name == "feat/test");
        checkout(&target, &project, "main", false).await.unwrap();

        let status_json = serde_json::to_value(&status_summary(&target, &project).await.unwrap()).unwrap();
        assert_eq!(status_json["isRepo"], true);

        // Reject traversal path on discard/stage/diff
        assert!(stage(&target, &project, &["../escape.txt".into()]).await.is_err());
        assert!(discard_file(&target, &project, "../escape.txt", true).await.is_err());
        assert!(file_diff(&target, &project, "../escape.txt", false).await.is_err());

        std::fs::remove_dir_all(dir).unwrap();
    }
}
