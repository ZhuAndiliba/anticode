use crate::{
    chat::{is_windows_drive_path, workspace_path_from_uri, workspace_uri},
    remote::Remote,
    ssh::{self, ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashSet, VecDeque},
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncWriteExt, time::timeout};
use url::Url;

const MAX_FILE: usize = 2 * 1024 * 1024;
const DIR: &str = "FILE_TYPE_DIRECTORY";
const FILE: &str = "FILE_TYPE_FILE";
const MAX_LIST_LIMIT: usize = 50_000;
const DEFAULT_SEARCH_LIMIT: usize = 500;
const MAX_SEARCH_LIMIT: usize = 5000;
const MAX_PREVIEW_CHARS: usize = 300;
const REMOTE_CMD_TIMEOUT: Duration = Duration::from_secs(30);

pub const DEFAULT_HOST_DIR_LIMIT: usize = 1000;
pub const MAX_HOST_DIR_LIMIT: usize = 2000;
const MAX_HOST_DIR_PATH_BYTES: usize = 4096;
const HOST_DIR_CMD_TIMEOUT: Duration = Duration::from_secs(12);
const HOST_DIR_START_SENTINEL: &str = "\0__AGD_DIR_START__\0";

pub const DIR_NOT_FOUND_PREFIX: &str = "DIR_NOT_FOUND:";
pub const DIR_NOT_A_DIRECTORY_PREFIX: &str = "DIR_NOT_A_DIRECTORY:";
pub const DIR_PERMISSION_DENIED_PREFIX: &str = "DIR_PERMISSION_DENIED:";

/// Single-line POSIX `sh` script with zero single quotes (`'`) and zero double backslashes (`\\`),
/// ensuring safe invocation via `shell_words::join` even when the remote login shell is
/// `fish`, `csh`, or `tcsh`.
const REMOTE_LIST_HOST_DIRS_SCRIPT: &str = concat!(
    "CDPATH=; ",
    "H=\"${HOME:-}\"; ",
    "if [ -z \"$H\" ]; then H=$(cd 2>/dev/null && pwd -L 2>/dev/null || pwd); fi; ",
    "if [ -z \"$H\" ]; then H=\"/\"; else H=$(cd -- \"$H\" 2>/dev/null && pwd -L 2>/dev/null || printf \"%s\" \"$H\"); fi; ",
    "R=\"$1\"; INC=\"$2\"; LIM=\"$3\"; ",
    "case \"$R\" in ",
    "\"\"|\"~\") T=\"$H\" ;; ",
    "\"~/\"*) Q=\"${R#??}\"; if [ \"$H\" = \"/\" ]; then T=\"/$Q\"; else T=\"$H/$Q\"; fi ;; ",
    "*) T=\"$R\" ;; ",
    "esac; ",
    "if [ ! -e \"$T\" ] && [ ! -L \"$T\" ]; then ",
    "P=\"$T\"; ",
    "while [ -n \"$P\" ] && [ \"$P\" != \"/\" ]; do ",
    "P=\"${P%/*}\"; [ -z \"$P\" ] && P=\"/\"; ",
    "if [ -e \"$P\" ] || [ -L \"$P\" ]; then ",
    "if [ -d \"$P\" ] && [ ! -x \"$P\" ]; then exit 22; fi; ",
    "break; ",
    "fi; ",
    "done; ",
    "exit 20; ",
    "fi; ",
    "if [ ! -d \"$T\" ]; then exit 21; fi; ",
    "if [ ! -r \"$T\" ] || [ ! -x \"$T\" ]; then exit 22; fi; ",
    "cd -- \"$T\" 2>/dev/null || exit 22; ",
    "C=$(pwd -L 2>/dev/null || pwd); ",
    "printf \"\\0__AGD_DIR_START__\\0H\\t%s\\0C\\t%s\\0\" \"$H\" \"$C\"; ",
    "N=0; TR=0; ",
    "for E in */; do ",
    "M=\"${E%/}\"; ",
    "[ -d \"$M\" ] || continue; ",
    "if [ \"$N\" -ge \"$LIM\" ]; then TR=1; break; fi; ",
    "N=$((N + 1)); ",
    "if [ -L \"$M\" ]; then L=1; else L=0; fi; ",
    "if [ -r \"$M\" ] && [ -x \"$M\" ]; then RD=1; else RD=0; fi; ",
    "printf \"D\\t%s\\t%s\\t%s\\0\" \"$L\" \"$RD\" \"$M\"; ",
    "done; ",
    "if [ \"$INC\" = \"1\" ] && [ \"$TR\" = \"0\" ]; then ",
    "for E in .[!.]*/ ..?*/; do ",
    "M=\"${E%/}\"; ",
    "[ -d \"$M\" ] || continue; ",
    "if [ \"$N\" -ge \"$LIM\" ]; then TR=1; break; fi; ",
    "N=$((N + 1)); ",
    "if [ -L \"$M\" ]; then L=1; else L=0; fi; ",
    "if [ -r \"$M\" ] && [ -x \"$M\" ]; then RD=1; else RD=0; fi; ",
    "printf \"D\\t%s\\t%s\\t%s\\0\" \"$L\" \"$RD\" \"$M\"; ",
    "done; ",
    "fi; ",
    "if [ \"$TR\" = \"1\" ]; then printf \"T\\t1\\0\"; fi"
);

pub(crate) const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    "__pycache__",
    ".venv",
];

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub directory: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostDirEntry {
    pub name: String,
    pub path: String,
    pub is_symlink: bool,
    pub is_hidden: bool,
    pub readable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostDirListing {
    pub current_path: String,
    pub home_path: String,
    pub parent_path: Option<String>,
    pub quick_roots: Vec<String>,
    pub entries: Vec<HostDirEntry>,
    pub truncated: bool,
    pub total_returned: usize,
    pub limit: usize,
}

#[derive(Debug)]
pub enum BinaryReadResult {
    Bytes(Vec<u8>),
    TooLarge(u64),
}

struct ProjectPath {
    root: String,
    parts: Vec<String>,
}

pub(crate) fn valid_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.chars().any(char::is_control)
}

fn remote_path(uri: &Url) -> Option<String> {
    workspace_path_from_uri(uri.as_str())
}

fn join_remote(parent: &str, name: &str) -> String {
    if parent == "/" || parent.ends_with('/') {
        format!("{parent}{name}")
    } else {
        format!("{parent}/{name}")
    }
}

fn split_remote(path: &str) -> Option<(&str, &str)> {
    let (parent, name) = path.rsplit_once('/')?;
    if name.is_empty() {
        return None;
    }
    if parent.is_empty() {
        return Some(("/", name));
    }
    let bytes = parent.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Some((&path[..=parent.len()], name));
    }
    Some((parent, name))
}

impl ProjectPath {
    fn new(project: &str, path: &str) -> Result<Self> {
        let root = workspace_uri(project)?;
        let parts = if path.is_empty() {
            Vec::new()
        } else {
            ensure!(path.split('/').all(valid_name), "invalidPath");
            path.split('/').map(str::to_owned).collect()
        };
        Ok(Self { root, parts })
    }

    async fn resolve(&self, remote: &Remote, kind: &str) -> Result<Url> {
        let mut uri = Url::parse(&self.root)?;
        for (index, segment) in self.parts.iter().enumerate() {
            let directory = index + 1 < self.parts.len() || kind == DIR;
            let result = remote
                .unary("ReadDir", json!({ "uri": uri.as_str() }))
                .await?;
            ensure!(
                entries(&uri, &result)?
                    .iter()
                    .any(|entry| entry.name == *segment && entry.directory == directory),
                "missingEntry"
            );
            uri.path_segments_mut()
                .map_err(|()| anyhow::anyhow!("invalidPath"))?
                .pop_if_empty()
                .push(segment);
        }
        ensure!(!self.parts.is_empty() || kind == DIR, "invalidPath");
        Ok(uri)
    }
}

fn entries(directory: &Url, result: &Value) -> Result<Vec<Entry>> {
    let parent = remote_path(directory).context("invalidPath")?;
    let mut entries = Vec::new();
    for row in result["entries"].as_array().into_iter().flatten() {
        let directory = match row["fileType"].as_str() {
            Some(DIR) => true,
            Some(FILE) => false,
            _ => continue,
        };
        let Some(path) = row["uri"].as_str().and_then(workspace_path_from_uri) else {
            continue;
        };
        let Some((entry_parent, name)) = split_remote(&path) else {
            continue;
        };
        if entry_parent == parent && valid_name(name) && path == join_remote(&parent, name) {
            entries.push(Entry {
                name: name.into(),
                directory,
            });
        }
    }
    entries.sort_unstable_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then(a.name.cmp(&b.name))
    });
    Ok(entries)
}

pub async fn list(remote: &Remote, project: &str, path: &str) -> Result<Vec<Entry>> {
    let uri = ProjectPath::new(project, path)?
        .resolve(remote, DIR)
        .await?;
    entries(
        &uri,
        &remote
            .unary("ReadDir", json!({ "uri": uri.as_str() }))
            .await?,
    )
}

fn check_text(text: &str) -> Result<()> {
    ensure!(text.len() <= MAX_FILE, "fileTooLarge");
    ensure!(
        !text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{000c}')),
        "notText"
    );
    Ok(())
}

async fn read_text(remote: &Remote, uri: &Url) -> Result<String> {
    let stat = remote
        .unary("StatUri", json!({ "uri": uri.as_str() }))
        .await?;
    ensure!(stat["fileType"] == FILE, "missingEntry");
    let size = stat["size"]
        .as_u64()
        .or_else(|| stat["size"].as_str()?.parse().ok())
        .unwrap_or_default();
    ensure!(size <= MAX_FILE as u64, "fileTooLarge");
    let result = remote
        .unary("ReadFile", json!({ "uri": uri.as_str() }))
        .await?;
    let content = result["content"].as_str().unwrap_or_default();
    ensure!(content.len() <= MAX_FILE.div_ceil(3) * 4, "fileTooLarge");
    let bytes = STANDARD.decode(content)?;
    let text = String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("notText"))?;
    check_text(&text)?;
    Ok(text)
}

pub async fn read(remote: &Remote, project: &str, path: &str) -> Result<String> {
    let uri = ProjectPath::new(project, path)?
        .resolve(remote, FILE)
        .await?;
    read_text(remote, &uri).await
}

pub async fn read_binary(
    remote: &Remote,
    project: &str,
    path: &str,
    max_bytes: usize,
) -> Result<BinaryReadResult> {
    let uri = ProjectPath::new(project, path)?
        .resolve(remote, FILE)
        .await?;
    let stat = remote
        .unary("StatUri", json!({ "uri": uri.as_str() }))
        .await?;
    ensure!(stat["fileType"] == FILE, "missingEntry");
    let size = stat["size"]
        .as_u64()
        .or_else(|| stat["size"].as_str()?.parse().ok())
        .unwrap_or_default();
    if size > max_bytes as u64 {
        return Ok(BinaryReadResult::TooLarge(size));
    }
    let result = remote
        .unary("ReadFile", json!({ "uri": uri.as_str() }))
        .await?;
    let content = result["content"].as_str().unwrap_or_default();
    let bytes = STANDARD.decode(content)?;
    if bytes.len() > max_bytes {
        return Ok(BinaryReadResult::TooLarge(bytes.len() as u64));
    }
    Ok(BinaryReadResult::Bytes(bytes))
}

pub async fn write(
    remote: &Remote,
    project: &str,
    path: &str,
    content: &str,
    previous: &str,
) -> Result<()> {
    check_text(content)?;
    let uri = ProjectPath::new(project, path)?
        .resolve(remote, FILE)
        .await?;
    if read_text(remote, &uri).await? != previous {
        bail!("fileChanged");
    }
    remote
        .unary(
            "WriteFile",
            json!({ "uri": uri.as_str(), "content": STANDARD.encode(content), "overwrite": true }),
        )
        .await?;
    Ok(())
}

pub async fn create(
    remote: &Remote,
    project: &str,
    parent: &str,
    name: &str,
    directory: bool,
) -> Result<()> {
    ensure!(valid_name(name), "invalidPath");
    let mut uri = ProjectPath::new(project, parent)?
        .resolve(remote, DIR)
        .await?;
    if directory {
        let listing = remote
            .unary("ReadDir", json!({ "uri": uri.as_str() }))
            .await?;
        let path = join_remote(&remote_path(&uri).context("invalidPath")?, name);
        ensure!(
            !listing["entries"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|entry| {
                    entry["uri"]
                        .as_str()
                        .and_then(workspace_path_from_uri)
                        .is_some_and(|entry| entry == path)
                }),
            "entryExists"
        );
    }
    uri.path_segments_mut()
        .ok()
        .context("invalidPath")?
        .pop_if_empty()
        .push(name);
    if directory {
        remote
            .unary("CreateDirectory", json!({ "uri": uri.as_str() }))
            .await?;
    } else {
        remote
            .unary(
                "WriteFile",
                json!({ "uri": uri.as_str(), "overwrite": false }),
            )
            .await?;
    }
    Ok(())
}

pub async fn delete(remote: &Remote, project: &str, path: &str, directory: bool) -> Result<()> {
    ensure!(!path.is_empty(), "invalidPath");
    let uri = ProjectPath::new(project, path)?
        .resolve(remote, if directory { DIR } else { FILE })
        .await?;
    remote
        .unary("DeleteFileOrDirectory", json!({ "uri": uri.as_str() }))
        .await?;
    Ok(())
}

fn rename_command(source: &str, target: &str, directory: bool) -> String {
    shell_words::join([
        "sh",
        "-c",
        r#"
exists() { [ -e "$1" ] || [ -L "$1" ]; }
if [ -L "$1" ] || ! [ "$3" "$1" ]; then exit 3; fi
if exists "$2"; then exit 4; fi
# -T is GNU-only; BSD/macOS mv rejects it. The exists check above already rules out moving into a directory.
if mv --version >/dev/null 2>&1; then mv -nT -- "$1" "$2"; else mv -n -- "$1" "$2"; fi
status=$?
if exists "$1" && exists "$2"; then exit 4; fi
if [ "$status" -eq 0 ] && ! exists "$1" && exists "$2"; then exit 0; fi
exit 1
"#,
        "rename",
        source,
        target,
        if directory { "-d" } else { "-f" },
    ])
}

pub async fn rename(
    remote: &Remote,
    project: &str,
    path: &str,
    name: &str,
    directory: bool,
) -> Result<()> {
    ensure!(!path.is_empty() && valid_name(name), "invalidPath");
    let uri = ProjectPath::new(project, path)?
        .resolve(remote, if directory { DIR } else { FILE })
        .await?;
    let source = remote_path(&uri).context("invalidPath")?;
    let (parent, _) = split_remote(&source).context("invalidPath")?;
    let target = join_remote(parent, name);
    if target == source {
        return Ok(());
    }
    match remote
        .rename_entry(
            &source,
            &target,
            directory,
            rename_command(&source, &target, directory),
        )
        .await?
    {
        0 => Ok(()),
        3 => bail!("missingEntry"),
        4 => bail!("entryExists"),
        _ => bail!("renameFailed"),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchMatch {
    pub path: String,
    pub line: usize,
    pub column: usize,
    pub preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceResult {
    pub files_changed: usize,
    pub replacements: usize,
}

pub(crate) fn normalize_project_root(project: &str) -> Result<String> {
    let trimmed = project.trim();
    ensure!(
        !trimmed.is_empty()
            && !trimmed.chars().any(char::is_control)
            && !trimmed.split(['/', '\\']).any(|seg| seg == ".."),
        "invalidProjectPath"
    );
    let uri = workspace_uri(trimmed)?;
    workspace_path_from_uri(&uri).context("invalidProjectPath")
}

pub(crate) fn validate_relative_path(path: &str) -> Result<String> {
    ensure!(!path.is_empty(), "invalidPath");
    let normalized = path.trim_start_matches("./");
    ensure!(!normalized.is_empty(), "invalidPath");
    ensure!(normalized.split('/').all(valid_name), "invalidPath");
    Ok(normalized.to_owned())
}

pub(crate) fn build_sh_command(script: &str, args: &[&str]) -> String {
    let mut parts = Vec::with_capacity(4 + args.len());
    parts.push("sh");
    parts.push("-c");
    parts.push(script);
    parts.push("agd");
    parts.extend_from_slice(args);
    shell_words::join(parts)
}

pub(crate) async fn run_remote_shell(
    transport: &TargetTransport,
    script: &str,
    args: &[&str],
    stdin_data: Option<&[u8]>,
    limit: Duration,
) -> Result<(u32, String, String)> {
    match transport {
        TargetTransport::Local => bail!("run_remote_shell requires WSL or SSH transport"),
        TargetTransport::Wsl { distro } => {
            let mut cmd = hidden_command("wsl.exe");
            cmd.args(["-d", distro, "--exec", "sh", "-c", script, "agd"])
                .args(args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            if let Some(input) = stdin_data {
                cmd.stdin(Stdio::piped());
                let mut child = cmd.spawn().context("Launching wsl.exe")?;
                if let Some(mut stdin) = child.stdin.take() {
                    stdin.write_all(input).await.context("Writing WSL stdin")?;
                    let _ = stdin.shutdown().await;
                }
                let output = timeout(limit, child.wait_with_output())
                    .await
                    .context("Timed out running command in WSL")?
                    .context("Waiting for wsl.exe command")?;
                Ok((
                    output.status.code().unwrap_or(1) as u32,
                    String::from_utf8_lossy(&output.stdout).into_owned(),
                    String::from_utf8_lossy(&output.stderr).into_owned(),
                ))
            } else {
                cmd.stdin(Stdio::null());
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
        }
        TargetTransport::Ssh(settings) => {
            let command = build_sh_command(script, args);
            if let Some(input) = stdin_data {
                let mut pooled = ssh::open_pooled_session(settings).await?;
                timeout(
                    limit,
                    exec_ssh_with_stdin(&mut pooled.channel, &command, input),
                )
                .await
                .context("Timed out running SSH command")?
            } else {
                ssh::exec_output_pooled(settings, &command, limit).await
            }
        }
    }
}

async fn exec_ssh_with_stdin(
    channel: &mut russh::Channel<russh::client::Msg>,
    command: &str,
    stdin_data: &[u8],
) -> Result<(u32, String, String)> {
    channel.exec(true, command).await?;
    for chunk in stdin_data.chunks(32 * 1024) {
        channel.data(chunk).await?;
    }
    channel.eof().await?;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = None;
    while let Some(event) = channel.wait().await {
        match event {
            russh::ChannelMsg::Data { data } if stdout.len() < 4 * 1024 * 1024 => {
                let remaining = (4 * 1024 * 1024usize).saturating_sub(stdout.len());
                stdout.extend_from_slice(&data[..data.len().min(remaining)]);
            }
            russh::ChannelMsg::ExtendedData { data, .. } if stderr.len() < 1024 * 1024 => {
                let remaining = (1024 * 1024usize).saturating_sub(stderr.len());
                stderr.extend_from_slice(&data[..data.len().min(remaining)]);
            }
            russh::ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
            russh::ChannelMsg::Close | russh::ChannelMsg::Failure => break,
            _ => {}
        }
    }
    Ok((
        exit_code.unwrap_or(1),
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&stderr).into_owned(),
    ))
}

fn is_ignored_dir(name: &str) -> bool {
    IGNORED_DIRS.contains(&name)
}

fn list_all_files_local(root: &Path, limit: usize) -> Result<Vec<String>> {
    ensure!(
        root.is_dir(),
        "Project directory does not exist: {}",
        root.display()
    );
    let mut files = Vec::new();
    let mut queue = VecDeque::new();
    queue.push_back(PathBuf::new());

    while let Some(rel_dir) = queue.pop_front() {
        if files.len() >= limit {
            break;
        }
        let abs_dir = if rel_dir.as_os_str().is_empty() {
            root.to_path_buf()
        } else {
            root.join(&rel_dir)
        };
        let Ok(read_dir) = std::fs::read_dir(&abs_dir) else {
            continue;
        };
        let mut entries_list: Vec<_> = read_dir.filter_map(std::result::Result::ok).collect();
        entries_list.sort_unstable_by_key(|e| e.file_name());

        for entry in entries_list {
            if files.len() >= limit {
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !valid_name(&name) {
                continue;
            }
            let next_rel = if rel_dir.as_os_str().is_empty() {
                PathBuf::from(&name)
            } else {
                rel_dir.join(&name)
            };
            if ft.is_dir() {
                if !is_ignored_dir(&name) {
                    queue.push_back(next_rel);
                }
            } else if ft.is_file() {
                let rel_str = next_rel.to_string_lossy().replace('\\', "/");
                files.push(rel_str);
            }
        }
    }

    files.sort_unstable();
    files.truncate(limit);
    Ok(files)
}

fn truncate_preview(raw: &str) -> String {
    let trimmed = raw.trim_end_matches(['\r', '\n']);
    let mut chars = trimmed.chars();
    let collected: String = chars.by_ref().take(MAX_PREVIEW_CHARS).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

fn byte_offset_to_column(line: &str, byte_offset: usize) -> usize {
    if byte_offset == 0 {
        return 1;
    }
    if let Some(prefix) = line.get(..byte_offset) {
        return prefix.chars().count() + 1;
    }
    line.char_indices()
        .take_while(|(idx, _)| *idx < byte_offset)
        .count()
        + 1
}

fn normalize_match_path(raw: &str) -> String {
    raw.replace('\\', "/").trim_start_matches("./").to_owned()
}

pub(crate) fn parse_rg_json_output(stdout: &str, max_results: usize) -> Vec<WorkspaceSearchMatch> {
    let mut matches = Vec::new();
    for line in stdout.lines() {
        if matches.len() >= max_results {
            break;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) != Some("match") {
            continue;
        }
        let Some(data) = value.get("data") else {
            continue;
        };
        let Some(raw_path) = data.pointer("/path/text").and_then(Value::as_str) else {
            continue;
        };
        let path = normalize_match_path(raw_path);
        if path.is_empty() || validate_relative_path(&path).is_err() {
            continue;
        }
        let line_number = data
            .get("line_number")
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok())
            .filter(|&n| n > 0)
            .unwrap_or(1);
        let line_text = data
            .pointer("/lines/text")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let preview = truncate_preview(line_text);
        let submatches = data.get("submatches").and_then(Value::as_array);
        if let Some(subs) = submatches
            && !subs.is_empty()
        {
            for sub in subs {
                if matches.len() >= max_results {
                    break;
                }
                let start = sub
                    .get("start")
                    .and_then(Value::as_u64)
                    .and_then(|n| usize::try_from(n).ok())
                    .unwrap_or(0);
                matches.push(WorkspaceSearchMatch {
                    path: path.clone(),
                    line: line_number,
                    column: byte_offset_to_column(line_text, start),
                    preview: preview.clone(),
                    root_path: None,
                    root_label: None,
                });
            }
        } else {
            matches.push(WorkspaceSearchMatch {
                path,
                line: line_number,
                column: 1,
                preview,
                root_path: None,
                root_label: None,
            });
        }
    }
    matches
}

pub(crate) fn parse_grep_output(
    stdout: &str,
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
    max_results: usize,
) -> Vec<WorkspaceSearchMatch> {
    let mut matches = Vec::new();
    for raw_line in stdout.lines() {
        if matches.len() >= max_results {
            break;
        }
        let line = raw_line.trim_end_matches('\r');
        let Some((raw_path, rest)) = line.split_once(':') else {
            continue;
        };
        let Some((line_str, content)) = rest.split_once(':') else {
            continue;
        };
        let Ok(line_number) = line_str.parse::<usize>() else {
            continue;
        };
        let path = normalize_match_path(raw_path);
        if path.is_empty() || validate_relative_path(&path).is_err() {
            continue;
        }
        let preview = truncate_preview(content);
        if !is_regex {
            let cols = find_literal_columns(content, query, case_sensitive);
            if !cols.is_empty() {
                for col in cols {
                    if matches.len() >= max_results {
                        break;
                    }
                    matches.push(WorkspaceSearchMatch {
                        path: path.clone(),
                        line: line_number.max(1),
                        column: col,
                        preview: preview.clone(),
                        root_path: None,
                        root_label: None,
                    });
                }
                continue;
            }
        }
        matches.push(WorkspaceSearchMatch {
            path,
            line: line_number.max(1),
            column: 1,
            preview,
            root_path: None,
            root_label: None,
        });
    }
    matches
}

fn find_literal_byte_ranges(
    haystack: &str,
    needle: &str,
    case_sensitive: bool,
) -> Vec<(usize, usize)> {
    if needle.is_empty() || haystack.is_empty() {
        return Vec::new();
    }
    let mut ranges = Vec::new();
    if case_sensitive {
        let mut offset = 0;
        while offset <= haystack.len() {
            let Some(found) = haystack[offset..].find(needle) else {
                break;
            };
            let start = offset + found;
            let end = start + needle.len();
            ranges.push((start, end));
            offset = end;
        }
        return ranges;
    }
    if needle.is_ascii() {
        let h_bytes = haystack.as_bytes();
        let n_bytes = needle.as_bytes();
        let n_len = n_bytes.len();
        if n_len > h_bytes.len() {
            return ranges;
        }
        let mut i = 0;
        while i + n_len <= h_bytes.len() {
            if h_bytes[i..i + n_len].eq_ignore_ascii_case(n_bytes) {
                ranges.push((i, i + n_len));
                i += n_len;
            } else {
                i += 1;
            }
        }
        return ranges;
    }

    let needle_chars: Vec<String> = needle
        .chars()
        .map(|c| c.to_lowercase().to_string())
        .collect();
    let hay_chars: Vec<(usize, char)> = haystack.char_indices().collect();
    let n_chars = needle_chars.len();
    if n_chars == 0 || n_chars > hay_chars.len() {
        return ranges;
    }
    let mut i = 0;
    while i + n_chars <= hay_chars.len() {
        let matched =
            (0..n_chars).all(|j| hay_chars[i + j].1.to_lowercase().to_string() == needle_chars[j]);
        if matched {
            let start = hay_chars[i].0;
            let end = if i + n_chars < hay_chars.len() {
                hay_chars[i + n_chars].0
            } else {
                haystack.len()
            };
            ranges.push((start, end));
            i += n_chars;
        } else {
            i += 1;
        }
    }
    ranges
}

fn find_literal_columns(line: &str, query: &str, case_sensitive: bool) -> Vec<usize> {
    find_literal_byte_ranges(line, query, case_sensitive)
        .into_iter()
        .map(|(start, _)| byte_offset_to_column(line, start))
        .collect()
}

pub(crate) fn replace_literal(
    content: &str,
    query: &str,
    replacement: &str,
    case_sensitive: bool,
) -> (String, usize) {
    let ranges = find_literal_byte_ranges(content, query, case_sensitive);
    if ranges.is_empty() {
        return (content.to_owned(), 0);
    }
    let count = ranges.len();
    let mut out = String::with_capacity(content.len());
    let mut last = 0;
    for (start, end) in ranges {
        out.push_str(&content[last..start]);
        out.push_str(replacement);
        last = end;
    }
    out.push_str(&content[last..]);
    (out, count)
}

fn search_local_fallback(
    root: &Path,
    query: &str,
    case_sensitive: bool,
    max_results: usize,
) -> Result<Vec<WorkspaceSearchMatch>> {
    let files = list_all_files_local(root, MAX_LIST_LIMIT)?;
    let mut matches = Vec::new();
    for rel_path in files {
        if matches.len() >= max_results {
            break;
        }
        let full = root.join(&rel_path);
        let Ok(meta) = std::fs::symlink_metadata(&full) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_FILE as u64 {
            continue;
        }
        let Ok(bytes) = std::fs::read(&full) else {
            continue;
        };
        if bytes.contains(&0) {
            continue;
        }
        let Ok(text) = String::from_utf8(bytes) else {
            continue;
        };
        for (idx, line) in text.lines().enumerate() {
            if matches.len() >= max_results {
                break;
            }
            let cols = find_literal_columns(line, query, case_sensitive);
            if cols.is_empty() {
                continue;
            }
            let preview = truncate_preview(line);
            for col in cols {
                if matches.len() >= max_results {
                    break;
                }
                matches.push(WorkspaceSearchMatch {
                    path: rel_path.clone(),
                    line: idx + 1,
                    column: col,
                    preview: preview.clone(),
                    root_path: None,
                    root_label: None,
                });
            }
        }
    }
    Ok(matches)
}

pub async fn search_workspace(
    target: &ResolvedTarget,
    project: &str,
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
    max_results: usize,
) -> Result<Vec<WorkspaceSearchMatch>> {
    let project_root = normalize_project_root(project)?;
    if query.is_empty() {
        return Ok(Vec::new());
    }
    ensure!(!query.contains('\0'), "Invalid search query.");
    let cap = if max_results == 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        max_results.min(MAX_SEARCH_LIMIT)
    };

    match &target.transport {
        TargetTransport::Local => {
            let root = PathBuf::from(&project_root);
            ensure!(
                root.is_dir(),
                "Project directory does not exist: {}",
                root.display()
            );
            let mut cmd = hidden_command("rg");
            cmd.current_dir(&root)
                .args([
                    "--json",
                    "--no-heading",
                    "--hidden",
                    "--max-filesize",
                    "2M",
                    "-g",
                    "!.git",
                    "-g",
                    "!.git/**",
                    "-g",
                    "!node_modules",
                    "-g",
                    "!node_modules/**",
                    "-g",
                    "!target",
                    "-g",
                    "!target/**",
                    "-g",
                    "!dist",
                    "-g",
                    "!dist/**",
                    "-g",
                    "!.next",
                    "-g",
                    "!.next/**",
                    "-g",
                    "!__pycache__",
                    "-g",
                    "!__pycache__/**",
                    "-g",
                    "!.venv",
                    "-g",
                    "!.venv/**",
                ])
                .stdin(Stdio::null())
                .kill_on_drop(true);
            if !case_sensitive {
                cmd.arg("-i");
            }
            if !is_regex {
                cmd.arg("-F");
            }
            cmd.args(["--", query, "."]);

            match timeout(REMOTE_CMD_TIMEOUT, cmd.output()).await {
                Ok(Ok(output)) => {
                    let code = output.status.code().unwrap_or(2);
                    if code == 0 || code == 1 {
                        let stdout = String::from_utf8_lossy(&output.stdout);
                        return Ok(parse_rg_json_output(&stdout, cap));
                    }
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    let msg = stderr.trim();
                    bail!(
                        "{}",
                        if msg.is_empty() {
                            "Workspace search failed."
                        } else {
                            msg
                        }
                    );
                }
                Ok(Err(err)) if err.kind() == std::io::ErrorKind::NotFound => {
                    if !is_regex {
                        let q = query.to_owned();
                        return tokio::task::spawn_blocking(move || {
                            search_local_fallback(&root, &q, case_sensitive, cap)
                        })
                        .await
                        .context("Local search worker panicked")?;
                    }
                    #[cfg(unix)]
                    {
                        let mut grep = hidden_command("grep");
                        grep.current_dir(&root)
                            .args([
                                "-rnIE",
                                "--exclude-dir=.git",
                                "--exclude-dir=node_modules",
                                "--exclude-dir=target",
                                "--exclude-dir=dist",
                                "--exclude-dir=.next",
                                "--exclude-dir=__pycache__",
                                "--exclude-dir=.venv",
                            ])
                            .stdin(Stdio::null())
                            .kill_on_drop(true);
                        if !case_sensitive {
                            grep.arg("-i");
                        }
                        grep.args(["--", query, "."]);
                        if let Ok(Ok(output)) = timeout(REMOTE_CMD_TIMEOUT, grep.output()).await {
                            let code = output.status.code().unwrap_or(2);
                            if code == 0 || code == 1 {
                                let stdout = String::from_utf8_lossy(&output.stdout);
                                return Ok(parse_grep_output(
                                    &stdout,
                                    query,
                                    case_sensitive,
                                    true,
                                    cap,
                                ));
                            }
                            let stderr = String::from_utf8_lossy(&output.stderr);
                            bail!("Regex search failed: {}", stderr.trim());
                        }
                    }
                    bail!(
                        "当前环境未安装 ripgrep (rg)，正则搜索需要 rg 支持，请切换为纯文本搜索或安装 rg。"
                    )
                }
                Ok(Err(err)) => Err(err).context("Running ripgrep search"),
                Err(_) => bail!("Workspace search timed out."),
            }
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let script = r#"
if [ ! -d "$1" ]; then
  echo "Project directory does not exist" >&2
  exit 2
fi
cd -- "$1" || exit 2
QUERY="$2"
CASE_SENSITIVE="$3"
IS_REGEX="$4"
if command -v rg >/dev/null 2>&1; then
  printf 'AGD_FORMAT:rg-json\n'
  set -- --json --no-heading --hidden --max-filesize 2M \
    -g '!.git' -g '!.git/**' \
    -g '!node_modules' -g '!node_modules/**' \
    -g '!target' -g '!target/**' \
    -g '!dist' -g '!dist/**' \
    -g '!.next' -g '!.next/**' \
    -g '!__pycache__' -g '!__pycache__/**' \
    -g '!.venv' -g '!.venv/**'
  if [ "$CASE_SENSITIVE" = "0" ]; then set -- "$@" -i; fi
  if [ "$IS_REGEX" = "0" ]; then set -- "$@" -F; fi
  rg "$@" -- "$QUERY" .
  rc=$?
  if [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ]; then exit 0; fi
  exit "$rc"
fi
printf 'AGD_FORMAT:grep\n'
set -- -rnI \
  --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=target \
  --exclude-dir=dist --exclude-dir=.next --exclude-dir=__pycache__ --exclude-dir=.venv
if [ "$CASE_SENSITIVE" = "0" ]; then set -- "$@" -i; fi
if [ "$IS_REGEX" = "1" ]; then set -- "$@" -E; else set -- "$@" -F; fi
grep "$@" -- "$QUERY" .
rc=$?
if [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ]; then exit 0; fi
exit "$rc"
"#;
            let case_flag = if case_sensitive { "1" } else { "0" };
            let regex_flag = if is_regex { "1" } else { "0" };
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                script,
                &[&project_root, query, case_flag, regex_flag],
                None,
                REMOTE_CMD_TIMEOUT,
            )
            .await?;
            if code != 0 {
                let msg = stderr.trim();
                bail!(
                    "{}",
                    if msg.is_empty() {
                        "Remote workspace search failed."
                    } else {
                        msg
                    }
                );
            }
            if let Some(rest) = stdout.strip_prefix("AGD_FORMAT:rg-json\n") {
                Ok(parse_rg_json_output(rest, cap))
            } else if let Some(rest) = stdout.strip_prefix("AGD_FORMAT:grep\n") {
                Ok(parse_grep_output(
                    rest,
                    query,
                    case_sensitive,
                    is_regex,
                    cap,
                ))
            } else {
                Ok(parse_grep_output(
                    &stdout,
                    query,
                    case_sensitive,
                    is_regex,
                    cap,
                ))
            }
        }
    }
}

pub async fn search_workspace_multi(
    target: &ResolvedTarget,
    roots: &[String],
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
    max_results: usize,
) -> Result<Vec<WorkspaceSearchMatch>> {
    if query.is_empty() || roots.is_empty() {
        return Ok(Vec::new());
    }
    let cap = if max_results == 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        max_results.min(MAX_SEARCH_LIMIT)
    };
    if roots.len() == 1 {
        return search_workspace(target, &roots[0], query, case_sensitive, is_regex, cap).await;
    }

    let labels = crate::workspaces::build_root_labels(roots);
    let mut combined = Vec::new();
    let mut last_error: Option<anyhow::Error> = None;
    let mut succeeded = 0usize;

    for (root, label) in roots.iter().zip(labels.iter()) {
        if combined.len() >= cap {
            break;
        }
        let remaining = cap - combined.len();
        match search_workspace(target, root, query, case_sensitive, is_regex, remaining).await {
            Ok(mut root_matches) => {
                succeeded += 1;
                for item in &mut root_matches {
                    item.root_path = Some(root.clone());
                    item.root_label = Some(label.clone());
                }
                combined.extend(root_matches);
            }
            Err(err) => {
                last_error = Some(err);
            }
        }
    }

    if succeeded == 0
        && let Some(err) = last_error
    {
        return Err(err);
    }
    combined.truncate(cap);
    Ok(combined)
}

fn replace_in_local_files(
    root: &Path,
    rel_paths: &[String],
    query: &str,
    replacement: &str,
    case_sensitive: bool,
) -> Result<ReplaceResult> {
    let canonical_root = std::fs::canonicalize(root)
        .with_context(|| format!("Resolving project directory {}", root.display()))?;
    let mut files_changed = 0usize;
    let mut replacements = 0usize;

    for rel in rel_paths {
        let mut target_path = root.to_path_buf();
        for seg in rel.split('/') {
            target_path.push(seg);
        }
        let Ok(meta) = std::fs::symlink_metadata(&target_path) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_FILE as u64 {
            continue;
        }
        let Ok(canonical_file) = std::fs::canonicalize(&target_path) else {
            continue;
        };
        ensure!(canonical_file.starts_with(&canonical_root), "invalidPath");
        let bytes = std::fs::read(&canonical_file)?;
        if bytes.contains(&0) {
            continue;
        }
        let Ok(content) = String::from_utf8(bytes) else {
            continue;
        };
        if check_text(&content).is_err() {
            continue;
        }
        let (updated, count) = replace_literal(&content, query, replacement, case_sensitive);
        if count > 0 && updated != content {
            ensure!(updated.len() <= MAX_FILE, "fileTooLarge");
            let parent = canonical_file.parent().context("invalidPath")?;
            let tmp = parent.join(format!(".agd-replace-{}.tmp", uuid::Uuid::new_v4()));
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut file = options.open(&tmp)?;
            let write_result = file
                .write_all(updated.as_bytes())
                .and_then(|()| file.set_permissions(meta.permissions()));
            drop(file);
            if let Err(err) = write_result.and_then(|()| std::fs::rename(&tmp, &canonical_file)) {
                let _ = std::fs::remove_file(&tmp);
                return Err(err.into());
            }
            files_changed += 1;
            replacements += count;
        }
    }

    Ok(ReplaceResult {
        files_changed,
        replacements,
    })
}

pub async fn replace_in_workspace(
    target: &ResolvedTarget,
    project: &str,
    query: &str,
    replacement: &str,
    paths: Option<Vec<String>>,
    case_sensitive: bool,
) -> Result<ReplaceResult> {
    let project_root = normalize_project_root(project)?;
    ensure!(!query.is_empty(), "Search query cannot be empty.");
    ensure!(
        !query.contains('\0') && !replacement.contains('\0'),
        "Null bytes are not allowed in replace text."
    );

    let candidate_paths: Vec<String> = match paths {
        Some(raw_paths) => {
            let mut seen = HashSet::new();
            let mut validated = Vec::with_capacity(raw_paths.len());
            for raw in raw_paths {
                let clean = raw.replace('\\', "/");
                let pp = ProjectPath::new(project, &clean)?;
                ensure!(!pp.parts.is_empty(), "invalidPath");
                let rel = pp.parts.join("/");
                if seen.insert(rel.clone()) {
                    validated.push(rel);
                }
            }
            validated
        }
        None => {
            let matches = search_workspace(
                target,
                project,
                query,
                case_sensitive,
                false,
                MAX_SEARCH_LIMIT,
            )
            .await?;
            let mut seen = HashSet::new();
            let mut validated = Vec::new();
            for m in matches {
                if let Ok(pp) = ProjectPath::new(project, &m.path)
                    && !pp.parts.is_empty()
                {
                    let rel = pp.parts.join("/");
                    if seen.insert(rel.clone()) {
                        validated.push(rel);
                    }
                }
            }
            validated
        }
    };

    if candidate_paths.is_empty() {
        return Ok(ReplaceResult {
            files_changed: 0,
            replacements: 0,
        });
    }

    match &target.transport {
        TargetTransport::Local => {
            let root = PathBuf::from(&project_root);
            let q = query.to_owned();
            let r = replacement.to_owned();
            tokio::task::spawn_blocking(move || {
                replace_in_local_files(&root, &candidate_paths, &q, &r, case_sensitive)
            })
            .await
            .context("Local replace worker panicked")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let payload = json!({
                "project": project_root,
                "query": query,
                "replacement": replacement,
                "caseSensitive": case_sensitive,
                "paths": candidate_paths,
                "maxFile": MAX_FILE,
            });
            let payload_bytes = serde_json::to_vec(&payload)?;
            let py_script = r#"
if command -v python3 >/dev/null 2>&1; then
  exec python3 -c '
import json, os, stat, sys, tempfile

cfg = json.load(sys.stdin)
root = os.path.realpath(cfg["project"])
query = cfg["query"]
replacement = cfg["replacement"]
case_sensitive = bool(cfg["caseSensitive"])
max_file = int(cfg["maxFile"])
files_changed = 0
replacements = 0

def replace_ci(text, needle, repl):
    if not needle:
        return text, 0
    if needle.isascii():
        low_t = text.lower()
        low_n = needle.lower()
        if len(low_t) == len(text):
            out = []
            idx = 0
            cnt = 0
            nlen = len(needle)
            while True:
                pos = low_t.find(low_n, idx)
                if pos == -1:
                    out.append(text[idx:])
                    break
                out.append(text[idx:pos])
                out.append(repl)
                idx = pos + nlen
                cnt += 1
            return "".join(out), cnt
    n_folded = [c.lower() for c in needle]
    n_len = len(n_folded)
    chars = list(text)
    out = []
    i = 0
    cnt = 0
    while i < len(chars):
        if i + n_len <= len(chars) and all(chars[i + j].lower() == n_folded[j] for j in range(n_len)):
            out.append(repl)
            i += n_len
            cnt += 1
        else:
            out.append(chars[i])
            i += 1
    return "".join(out), cnt

for rel in cfg["paths"]:
    parts = rel.split("/")
    if not parts or any(p in ("", ".", "..") or "\\" in p for p in parts):
        continue
    full = os.path.join(root, *parts)
    if os.path.islink(full) or not os.path.isfile(full):
        continue
    real_full = os.path.realpath(full)
    if real_full != root and not real_full.startswith(root + os.sep):
        continue
    old_stat = os.stat(real_full)
    if old_stat.st_size > max_file:
        continue
    with open(real_full, "rb") as f:
        raw = f.read()
    if b"\x00" in raw:
        continue
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        continue
    if case_sensitive:
        cnt = text.count(query)
        updated = text.replace(query, replacement) if cnt else text
    else:
        updated, cnt = replace_ci(text, query, replacement)
    if cnt > 0 and updated != text:
        encoded = updated.encode("utf-8")
        if len(encoded) > max_file:
            continue
        fd, tmp = tempfile.mkstemp(prefix=".agd-replace-", dir=os.path.dirname(real_full))
        try:
            with os.fdopen(fd, "wb") as out_f:
                out_f.write(encoded)
                out_f.flush()
                os.fchmod(out_f.fileno(), stat.S_IMODE(old_stat.st_mode))
            os.replace(tmp, real_full)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        files_changed += 1
        replacements += cnt

print(json.dumps({"filesChanged": files_changed, "replacements": replacements}))
'
fi
exit 127
"#;
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                py_script,
                &[],
                Some(&payload_bytes),
                REMOTE_CMD_TIMEOUT,
            )
            .await?;
            if code == 0 {
                let parsed: ReplaceResult =
                    serde_json::from_str(stdout.trim()).context("Parsing remote replace result")?;
                return Ok(parsed);
            }
            if code != 127 {
                bail!("Remote replace failed: {}", stderr.trim());
            }

            // Pure POSIX fallback when python3 is unavailable on target
            let mut files_changed = 0usize;
            let mut replacements = 0usize;
            for rel in &candidate_paths {
                let read_script = r#"
target="$1/$2"
if [ -L "$target" ] || [ ! -f "$target" ]; then exit 3; fi
root=$(cd -- "$1" 2>/dev/null && pwd -P) || exit 3
dir=$(cd -- "$(dirname -- "$target")" 2>/dev/null && pwd -P) || exit 3
case "$dir/" in
  "${root%/}/"*) ;;
  *) exit 3 ;;
esac
size=$(wc -c < "$target")
if [ "$size" -gt "$3" ]; then exit 4; fi
base64 < "$target"
"#;
                let max_str = MAX_FILE.to_string();
                let (rc, b64_out, _) = run_remote_shell(
                    &target.transport,
                    read_script,
                    &[&project_root, rel, &max_str],
                    None,
                    REMOTE_CMD_TIMEOUT,
                )
                .await?;
                if rc != 0 {
                    continue;
                }
                let cleaned_b64: String = b64_out.chars().filter(|c| !c.is_whitespace()).collect();
                let Ok(raw) = STANDARD.decode(&cleaned_b64) else {
                    continue;
                };
                if raw.contains(&0) {
                    continue;
                }
                let Ok(content) = String::from_utf8(raw) else {
                    continue;
                };
                if check_text(&content).is_err() {
                    continue;
                }
                let (updated, count) =
                    replace_literal(&content, query, replacement, case_sensitive);
                if count > 0 && updated != content && updated.len() <= MAX_FILE {
                    let write_script = r#"
target="$1/$2"
if [ -L "$target" ] || [ ! -f "$target" ]; then exit 3; fi
root=$(cd -- "$1" 2>/dev/null && pwd -P) || exit 3
dir=$(cd -- "$(dirname -- "$target")" 2>/dev/null && pwd -P) || exit 3
case "$dir/" in
  "${root%/}/"*) ;;
  *) exit 3 ;;
esac
tmp="${target}.agd-tmp-$$"
# cp -p keeps the original mode; the redirect then only replaces the content.
if cp -p -- "$target" "$tmp" && base64 -d > "$tmp" && mv -f -- "$tmp" "$target"; then
  exit 0
fi
rm -f -- "$tmp"
exit 1
"#;
                    let encoded = STANDARD.encode(updated.as_bytes());
                    let (wrc, _, werr) = run_remote_shell(
                        &target.transport,
                        write_script,
                        &[&project_root, rel],
                        Some(encoded.as_bytes()),
                        REMOTE_CMD_TIMEOUT,
                    )
                    .await?;
                    if wrc != 0 {
                        bail!("Failed writing replaced file '{rel}': {}", werr.trim());
                    }
                    files_changed += 1;
                    replacements += count;
                }
            }
            Ok(ReplaceResult {
                files_changed,
                replacements,
            })
        }
    }
}

pub fn wsl_path_to_windows_unc(distro: &str, linux_path: &str) -> Result<String> {
    let distro = distro.trim();
    ensure!(
        !distro.is_empty()
            && !distro.contains('/')
            && !distro.contains('\\')
            && !distro.contains("..")
            && !distro.chars().any(char::is_control),
        "Invalid WSL distribution name."
    );
    let trimmed = linux_path.trim();
    ensure!(
        trimmed.starts_with('/') && !trimmed.chars().any(char::is_control),
        "WSL path must be an absolute Linux path."
    );
    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        match seg {
            "" | "." => {}
            ".." => bail!("WSL path cannot contain parent traversal ('..')."),
            other => {
                ensure!(!other.contains('\\'), "Invalid WSL path segment.");
                segments.push(other);
            }
        }
    }
    if segments.is_empty() {
        Ok(format!(r"\\wsl.localhost\{distro}\"))
    } else {
        Ok(format!(r"\\wsl.localhost\{distro}\{}", segments.join(r"\")))
    }
}

pub(crate) fn validate_local_absolute_path(path: &str) -> Result<String> {
    let trimmed = path.trim();
    ensure!(
        !trimmed.is_empty() && !trimmed.chars().any(char::is_control),
        "Invalid path."
    );
    ensure!(!trimmed.starts_with('-'), "Path cannot start with '-'.");
    ensure!(
        !trimmed.split(['/', '\\']).any(|seg| seg == ".."),
        "Path cannot contain parent traversal ('..')."
    );
    let is_unc = if let Some(rest) = trimmed.strip_prefix(r"\\") {
        let mut parts = rest.split('\\').filter(|s| !s.is_empty());
        parts.next().is_some() && parts.next().is_some()
    } else {
        false
    };
    let is_posix = trimmed.starts_with('/') && !trimmed.starts_with("//");
    ensure!(
        is_posix || is_windows_drive_path(trimmed) || is_unc,
        "Path must be an absolute local path."
    );
    Ok(trimmed.to_owned())
}

#[cfg(any(windows, test))]
pub(crate) fn normalize_windows_path(path: &str) -> String {
    path.trim().replace('/', r"\")
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WindowsExplorerLaunch {
    SelectRawArg(String),
    OpenRootDir(String),
}

#[cfg(any(windows, test))]
pub(crate) fn windows_explorer_launch(win_path: &str) -> Result<WindowsExplorerLaunch> {
    let clean = normalize_windows_path(win_path);
    ensure!(
        !clean.is_empty()
            && !clean.contains('"')
            && !clean.chars().any(char::is_control)
            && !clean.split('\\').any(|seg| seg == ".."),
        "Invalid Windows path for Explorer."
    );
    let bytes = clean.as_bytes();
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && clean[2..].chars().all(|c| c == '\\')
    {
        let drive = (bytes[0] as char).to_ascii_uppercase();
        return Ok(WindowsExplorerLaunch::OpenRootDir(format!(r"{drive}:\")));
    }
    if let Some(rest) = clean.strip_prefix(r"\\") {
        let parts: Vec<&str> = rest.split('\\').filter(|s| !s.is_empty()).collect();
        ensure!(parts.len() >= 2, "Invalid UNC path for Explorer.");
        if parts.len() == 2 {
            return Ok(WindowsExplorerLaunch::OpenRootDir(format!(
                r"\\{}\{}\",
                parts[0], parts[1]
            )));
        }
        return Ok(WindowsExplorerLaunch::SelectRawArg(format!(
            r#"/select,"\\{}""#,
            parts.join(r"\")
        )));
    }
    let trimmed = clean.trim_end_matches('\\');
    ensure!(!trimmed.is_empty(), "Invalid Windows path for Explorer.");
    Ok(WindowsExplorerLaunch::SelectRawArg(format!(
        r#"/select,"{trimmed}""#
    )))
}

#[cfg(windows)]
fn spawn_windows_explorer(path: &str) -> Result<()> {
    match windows_explorer_launch(path)? {
        WindowsExplorerLaunch::SelectRawArg(select_arg) => {
            let mut cmd = hidden_command("explorer.exe");
            cmd.raw_arg(select_arg);
            cmd.spawn().context("Launching Windows Explorer")?;
        }
        WindowsExplorerLaunch::OpenRootDir(root_dir) => {
            hidden_command("explorer.exe")
                .arg(&root_dir)
                .spawn()
                .context("Launching Windows Explorer")?;
        }
    }
    Ok(())
}

pub async fn reveal_in_explorer(target: &ResolvedTarget, path: &str) -> Result<()> {
    let trimmed = path.trim();
    ensure!(
        !trimmed.is_empty() && !trimmed.chars().any(char::is_control),
        "Invalid path."
    );

    match &target.transport {
        TargetTransport::Ssh(_) => {
            bail!(
                "远程 SSH 主机上的路径暂不支持在本地文件管理器中显示，请复制路径或在内置文件树中查看。"
            )
        }
        TargetTransport::Wsl { distro } => {
            let unc = wsl_path_to_windows_unc(distro, trimmed)?;
            #[cfg(windows)]
            {
                return spawn_windows_explorer(&unc);
            }
            #[cfg(not(windows))]
            {
                let _ = unc;
                bail!("WSL 路径仅在 Windows 环境下支持在资源管理器中显示。")
            }
        }
        TargetTransport::Local => {
            let clean = validate_local_absolute_path(trimmed)?;
            #[cfg(target_os = "windows")]
            {
                return spawn_windows_explorer(&clean);
            }
            #[cfg(target_os = "macos")]
            {
                hidden_command("open")
                    .args(["-R", &clean])
                    .spawn()
                    .context("Launching Finder")?;
                return Ok(());
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                let p = Path::new(&clean);
                let dir = if p.is_dir() {
                    p
                } else {
                    p.parent().unwrap_or_else(|| Path::new("/"))
                };
                hidden_command("xdg-open")
                    .arg(dir)
                    .spawn()
                    .context("Launching xdg-open")?;
                Ok(())
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EditorKind {
    Cursor,
    VsCode,
    Windsurf,
    Zed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExternalEditorPlan {
    pub program: String,
    pub args: Vec<String>,
}

fn parse_editor_preference(editor: &str) -> Result<Vec<EditorKind>> {
    match editor.trim().to_ascii_lowercase().as_str() {
        "" | "auto" => Ok(vec![
            EditorKind::Cursor,
            EditorKind::VsCode,
            EditorKind::Windsurf,
            EditorKind::Zed,
        ]),
        "cursor" => Ok(vec![EditorKind::Cursor]),
        "vscode" | "code" => Ok(vec![EditorKind::VsCode]),
        "windsurf" => Ok(vec![EditorKind::Windsurf]),
        "zed" => Ok(vec![EditorKind::Zed]),
        other => bail!("Unsupported external editor '{other}'."),
    }
}

fn editor_binary_candidates(kind: EditorKind) -> &'static [&'static str] {
    #[cfg(windows)]
    {
        match kind {
            EditorKind::Cursor => &["cursor.cmd", "cursor.exe", "cursor"],
            EditorKind::VsCode => &["code.cmd", "code.exe", "code"],
            EditorKind::Windsurf => &["windsurf.cmd", "windsurf.exe", "windsurf"],
            EditorKind::Zed => &["zed.exe", "zed"],
        }
    }
    #[cfg(not(windows))]
    {
        match kind {
            EditorKind::Cursor => &["cursor"],
            EditorKind::VsCode => &["code"],
            EditorKind::Windsurf => &["windsurf"],
            EditorKind::Zed => &["zed"],
        }
    }
}

fn find_executable_in_path(names: &[&str]) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

#[cfg(windows)]
fn find_windows_known_editor(kind: EditorKind) -> Option<String> {
    let local_app_data = std::env::var_os("LOCALAPPDATA")?;
    let base = PathBuf::from(local_app_data).join("Programs");
    let rels: &[&str] = match kind {
        EditorKind::Cursor => &[r"cursor\resources\app\bin\cursor.cmd", r"cursor\Cursor.exe"],
        EditorKind::VsCode => &[
            r"Microsoft VS Code\bin\code.cmd",
            r"Microsoft VS Code\Code.exe",
        ],
        EditorKind::Windsurf => &[r"Windsurf\bin\windsurf.cmd", r"Windsurf\Windsurf.exe"],
        EditorKind::Zed => &[r"Zed\Zed.exe"],
    };
    for rel in rels {
        let p = base.join(rel);
        if p.is_file() {
            return Some(p.to_string_lossy().into_owned());
        }
    }
    None
}

fn resolve_editor_binary(kind: EditorKind) -> Option<String> {
    if let Some(found) = find_executable_in_path(editor_binary_candidates(kind)) {
        return Some(found);
    }
    #[cfg(windows)]
    if let Some(found) = find_windows_known_editor(kind) {
        return Some(found);
    }
    None
}

pub(crate) fn format_path_with_location(
    path: &str,
    line: Option<usize>,
    column: Option<usize>,
) -> String {
    match (line.filter(|&l| l > 0), column.filter(|&c| c > 0)) {
        (Some(l), Some(c)) => format!("{path}:{l}:{c}"),
        (Some(l), None) => format!("{path}:{l}"),
        _ => path.to_owned(),
    }
}

pub(crate) fn build_editor_plan(
    kind: EditorKind,
    binary: &str,
    wsl_distro: Option<&str>,
    path: &str,
    line: Option<usize>,
    column: Option<usize>,
) -> Result<ExternalEditorPlan> {
    let trimmed = if let Some(distro) = wsl_distro {
        let _ = wsl_path_to_windows_unc(distro, path)?;
        path.trim().to_owned()
    } else {
        validate_local_absolute_path(path)?
    };
    let has_line = line.is_some_and(|l| l > 0);

    match kind {
        EditorKind::Cursor | EditorKind::VsCode | EditorKind::Windsurf => {
            let mut args = Vec::new();
            if let Some(distro) = wsl_distro {
                args.push("--remote".to_owned());
                args.push(format!("wsl+{distro}"));
            }
            if has_line {
                args.push("--goto".to_owned());
                args.push(format_path_with_location(&trimmed, line, column));
            } else {
                args.push(trimmed);
            }
            Ok(ExternalEditorPlan {
                program: binary.to_owned(),
                args,
            })
        }
        EditorKind::Zed => {
            let effective_path = if let Some(distro) = wsl_distro {
                wsl_path_to_windows_unc(distro, &trimmed)?
            } else {
                trimmed
            };
            Ok(ExternalEditorPlan {
                program: binary.to_owned(),
                args: vec![format_path_with_location(&effective_path, line, column)],
            })
        }
    }
}

fn open_with_system_default(path: &str) -> Result<()> {
    #[cfg(target_os = "windows")]
    {
        let win_path = normalize_windows_path(path);
        ensure!(
            !win_path.is_empty()
                && !win_path.contains('"')
                && !win_path.chars().any(char::is_control),
            "Invalid Windows path."
        );
        hidden_command("explorer.exe")
            .arg(&win_path)
            .spawn()
            .context("Opening path with default Windows handler")?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        hidden_command("open")
            .arg(path)
            .spawn()
            .context("Opening path with macOS open")?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        hidden_command("xdg-open")
            .arg(path)
            .spawn()
            .context("Opening path with xdg-open")?;
        Ok(())
    }
}

pub async fn open_in_external_editor(
    target: &ResolvedTarget,
    path: &str,
    line: Option<usize>,
    column: Option<usize>,
    editor: &str,
) -> Result<()> {
    let preferences = parse_editor_preference(editor)?;

    let (validated_path, wsl_distro) = match &target.transport {
        TargetTransport::Local => (validate_local_absolute_path(path)?, None),
        TargetTransport::Wsl { distro } => {
            let _ = wsl_path_to_windows_unc(distro, path)?;
            #[cfg(not(windows))]
            {
                bail!("WSL 路径仅在 Windows 环境下支持使用外部编辑器打开。")
            }
            #[cfg(windows)]
            {
                (path.trim().to_owned(), Some(distro.as_str()))
            }
        }
        TargetTransport::Ssh(_) => {
            bail!("远程 SSH 主机上的文件暂不支持直接用本机外部编辑器打开，请在内置编辑器中查看。")
        }
    };

    for kind in preferences {
        if let Some(binary) = resolve_editor_binary(kind) {
            let plan = build_editor_plan(kind, &binary, wsl_distro, &validated_path, line, column)?;
            hidden_command(&plan.program)
                .args(&plan.args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .with_context(|| format!("Launching external editor {}", plan.program))?;
            return Ok(());
        }
    }

    // Fallback to system default opener when no configured IDE is found
    let fallback_path = if let Some(distro) = wsl_distro {
        wsl_path_to_windows_unc(distro, &validated_path)?
    } else {
        validated_path
    };
    open_with_system_default(&fallback_path)
}

fn clamp_host_dir_limit(limit: Option<usize>) -> usize {
    match limit {
        None | Some(0) => DEFAULT_HOST_DIR_LIMIT,
        Some(n) => n.min(MAX_HOST_DIR_LIMIT),
    }
}

fn validate_raw_host_dir_input(path: Option<&str>) -> Result<String> {
    let Some(raw) = path else {
        return Ok(String::new());
    };
    ensure!(
        raw.len() <= MAX_HOST_DIR_PATH_BYTES,
        "目录路径过长（最多 {MAX_HOST_DIR_PATH_BYTES} 字节）。"
    );
    ensure!(
        !raw.contains('\0') && !raw.chars().any(char::is_control),
        "目录路径无效，不允许包含控制字符。"
    );
    Ok(raw.trim().to_owned())
}

fn collapse_posix_slashes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_slash = false;
    for ch in input.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
                prev_slash = true;
            }
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    while out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    out
}

fn prepare_remote_dir_arg(path: Option<&str>) -> Result<String> {
    let trimmed = validate_raw_host_dir_input(path)?;
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed == "~" {
        return Ok("~".to_owned());
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        let collapsed = collapse_posix_slashes(&format!("/{rest}"));
        if collapsed == "/" {
            return Ok("~".to_owned());
        }
        return Ok(format!("~{collapsed}"));
    }
    if trimmed.starts_with('/') {
        return Ok(collapse_posix_slashes(&trimmed));
    }
    bail!("WSL / SSH 目录路径必须以 / 或 ~ 开头。")
}

fn clean_posix_absolute_path(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty()
            && trimmed.starts_with('/')
            && !trimmed.contains('\0')
            && !trimmed.contains('\u{FFFD}')
            && !trimmed.chars().any(char::is_control)
            && !trimmed.split('/').any(|seg| seg == ".."),
        "远端返回的目录路径无效。"
    );
    Ok(collapse_posix_slashes(trimmed))
}

fn posix_parent_path(path: &str) -> Option<String> {
    let cleaned = collapse_posix_slashes(path);
    if cleaned.is_empty() || cleaned == "/" {
        return None;
    }
    match cleaned.rsplit_once('/') {
        Some(("", _)) => Some("/".to_owned()),
        Some((parent, _)) => Some(parent.to_owned()),
        None => None,
    }
}

fn sort_host_dir_entries(entries: &mut [HostDirEntry]) {
    entries.sort_unstable_by(|a, b| {
        a.is_hidden
            .cmp(&b.is_hidden)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
}

fn map_remote_dir_exit_error(code: u32, display_target: &str, stderr: &str) -> anyhow::Error {
    let shown = if display_target.is_empty() {
        "~"
    } else {
        display_target
    };
    match code {
        20 => anyhow::anyhow!("{DIR_NOT_FOUND_PREFIX}远端目录不存在：{shown}"),
        21 => anyhow::anyhow!(
            "{DIR_NOT_A_DIRECTORY_PREFIX}该路径不是目录（或符号链接目标无效）：{shown}"
        ),
        22 => anyhow::anyhow!("{DIR_PERMISSION_DENIED_PREFIX}无权访问远端目录：{shown}"),
        _ => {
            let err = stderr.trim();
            if err.is_empty() {
                anyhow::anyhow!("读取远端目录失败（退出码 {code}）。")
            } else {
                anyhow::anyhow!("读取远端目录失败（退出码 {code}）：{err}")
            }
        }
    }
}

fn parse_remote_dir_listing(stdout: &str, limit: usize) -> Result<HostDirListing> {
    let (_, payload) = stdout
        .split_once(HOST_DIR_START_SENTINEL)
        .context("未能解析远端目录输出（缺少协议起始标记）。")?;

    let mut raw_home: Option<&str> = None;
    let mut raw_current: Option<&str> = None;
    let mut raw_entries: Vec<(bool, bool, &str)> = Vec::new();
    let mut truncated = false;

    for record in payload.split('\0') {
        if record.is_empty() {
            continue;
        }
        let mut head = record.splitn(2, '\t');
        let Some(tag) = head.next() else {
            continue;
        };
        let rest = head.next().unwrap_or("");
        match tag {
            "H" => raw_home = Some(rest),
            "C" => raw_current = Some(rest),
            "T" => {
                if rest == "1" {
                    truncated = true;
                }
            }
            "D" => {
                let mut fields = record.splitn(4, '\t');
                let _ = fields.next();
                let Some(link_flag) = fields.next() else {
                    continue;
                };
                let Some(readable_flag) = fields.next() else {
                    continue;
                };
                let Some(name) = fields.next() else {
                    continue;
                };
                raw_entries.push((link_flag == "1", readable_flag == "1", name));
            }
            _ => {}
        }
    }

    let current_path = clean_posix_absolute_path(
        raw_current.context("未能解析远端当前目录路径。")?,
    )?;
    let home_path = raw_home
        .and_then(|h| clean_posix_absolute_path(h).ok())
        .unwrap_or_else(|| "/".to_owned());
    let parent_path = posix_parent_path(&current_path);

    let mut seen = HashSet::new();
    let mut entries = Vec::new();
    for (is_symlink, readable, name) in raw_entries {
        if !valid_name(name) || name.contains('\u{FFFD}') {
            continue;
        }
        if !seen.insert(name.to_owned()) {
            continue;
        }
        if entries.len() >= limit {
            truncated = true;
            break;
        }
        entries.push(HostDirEntry {
            path: join_remote(&current_path, name),
            is_hidden: name.starts_with('.'),
            name: name.to_owned(),
            is_symlink,
            readable,
        });
    }

    sort_host_dir_entries(&mut entries);
    let total_returned = entries.len();

    Ok(HostDirListing {
        current_path,
        home_path,
        parent_path,
        quick_roots: vec!["/".to_owned()],
        entries,
        truncated,
        total_returned,
        limit,
    })
}

fn lexical_normalize_local_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(_) | Component::RootDir => stack.push(comp),
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(stack.last(), Some(Component::Normal(_))) {
                    stack.pop();
                }
            }
            Component::Normal(_) => stack.push(comp),
        }
    }
    let mut out = PathBuf::new();
    for comp in stack {
        out.push(comp.as_os_str());
    }
    out
}

fn format_local_dir_path(path: &Path) -> String {
    let raw = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        let normalized = raw.replace('/', "\\");
        let bytes = normalized.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            let drive = (bytes[0] as char).to_ascii_uppercase();
            let rest = &normalized[2..];
            let trimmed_rest = rest.trim_end_matches('\\');
            if trimmed_rest.is_empty() {
                return format!("{drive}:\\");
            }
            return format!("{drive}:{trimmed_rest}");
        }
        if normalized.starts_with(r"\\") {
            let trimmed = normalized.trim_end_matches('\\');
            if trimmed.len() >= 2 {
                return trimmed.to_owned();
            }
        }
        normalized
    }
    #[cfg(not(windows))]
    {
        if raw.is_empty() {
            "/".to_owned()
        } else {
            collapse_posix_slashes(&raw)
        }
    }
}

fn local_parent_path(current_path: &Path) -> Option<String> {
    let parent = current_path.parent()?;
    let formatted = format_local_dir_path(parent);
    if formatted.is_empty() || formatted == format_local_dir_path(current_path) {
        None
    } else {
        Some(formatted)
    }
}

fn local_quick_roots() -> Vec<String> {
    #[cfg(windows)]
    {
        let mut roots = Vec::new();
        for drive in b'A'..=b'Z' {
            let root = format!("{}:\\", drive as char);
            if Path::new(&root).exists() {
                roots.push(root);
            }
        }
        if roots.is_empty() {
            roots.push(r"C:\".to_owned());
        }
        roots
    }
    #[cfg(not(windows))]
    {
        vec!["/".to_owned()]
    }
}

fn resolve_local_home_path() -> PathBuf {
    let fallback = {
        #[cfg(windows)]
        {
            PathBuf::from(r"C:\")
        }
        #[cfg(not(windows))]
        {
            PathBuf::from("/")
        }
    };
    let raw = std::env::home_dir()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(fallback);
    lexical_normalize_local_path(&raw)
}

fn resolve_local_target_path(raw_trimmed: &str, home: &Path) -> Result<PathBuf> {
    if raw_trimmed.is_empty() || raw_trimmed == "~" {
        return Ok(home.to_path_buf());
    }
    if let Some(rest) = raw_trimmed
        .strip_prefix("~/")
        .or_else(|| raw_trimmed.strip_prefix("~\\"))
    {
        let sub = rest.trim_start_matches(['/', '\\']);
        let joined = if sub.is_empty() {
            home.to_path_buf()
        } else {
            home.join(sub)
        };
        return Ok(lexical_normalize_local_path(&joined));
    }

    #[cfg(windows)]
    {
        let bytes = raw_trimmed.as_bytes();
        let is_drive_only = bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
        let is_drive_abs = is_windows_drive_path(raw_trimmed);
        let is_unc = raw_trimmed.starts_with(r"\\") && raw_trimmed.len() > 2;
        ensure!(
            is_drive_only || is_drive_abs || is_unc,
            "本机目录路径必须为绝对路径（如 C:\\Users\\me）或以 ~ 开头。"
        );
        let candidate = if is_drive_only {
            format!("{}\\", raw_trimmed)
        } else {
            raw_trimmed.to_owned()
        };
        Ok(lexical_normalize_local_path(Path::new(&candidate)))
    }
    #[cfg(not(windows))]
    {
        ensure!(
            raw_trimmed.starts_with('/'),
            "本机目录路径必须以 / 或 ~ 开头。"
        );
        Ok(lexical_normalize_local_path(Path::new(raw_trimmed)))
    }
}

fn is_local_dir_hidden(name: &str, entry: &std::fs::DirEntry) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        if let Ok(meta) = entry.metadata() {
            return (meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = entry;
    }
    false
}

fn list_local_directories_sync(
    raw_path: Option<String>,
    include_hidden: bool,
    limit: usize,
) -> Result<HostDirListing> {
    let trimmed = validate_raw_host_dir_input(raw_path.as_deref())?;
    let home_buf = resolve_local_home_path();
    let home_path = format_local_dir_path(&home_buf);
    let target_buf = resolve_local_target_path(&trimmed, &home_buf)?;
    let display_target = format_local_dir_path(&target_buf);

    match std::fs::metadata(&target_buf) {
        Ok(meta) => {
            if !meta.is_dir() {
                bail!("{DIR_NOT_A_DIRECTORY_PREFIX}该路径不是目录：{display_target}");
            }
        }
        Err(err) => match err.kind() {
            std::io::ErrorKind::PermissionDenied => {
                bail!("{DIR_PERMISSION_DENIED_PREFIX}无权访问目录：{display_target}");
            }
            std::io::ErrorKind::NotADirectory => {
                bail!("{DIR_NOT_A_DIRECTORY_PREFIX}该路径不是目录：{display_target}");
            }
            std::io::ErrorKind::NotFound => match std::fs::symlink_metadata(&target_buf) {
                Ok(lmeta) if lmeta.file_type().is_symlink() => {
                    bail!(
                        "{DIR_NOT_A_DIRECTORY_PREFIX}该路径不是目录（或符号链接目标无效）：{display_target}"
                    );
                }
                Err(lerr) if lerr.kind() == std::io::ErrorKind::PermissionDenied => {
                    bail!("{DIR_PERMISSION_DENIED_PREFIX}无权访问目录：{display_target}");
                }
                _ => {
                    bail!("{DIR_NOT_FOUND_PREFIX}目录不存在：{display_target}");
                }
            },
            _ => return Err(err).with_context(|| format!("读取目录信息失败：{display_target}")),
        },
    }

    let read_dir = std::fs::read_dir(&target_buf).map_err(|err| match err.kind() {
        std::io::ErrorKind::PermissionDenied => {
            anyhow::anyhow!("{DIR_PERMISSION_DENIED_PREFIX}无权访问目录：{display_target}")
        }
        std::io::ErrorKind::NotFound => {
            anyhow::anyhow!("{DIR_NOT_FOUND_PREFIX}目录不存在：{display_target}")
        }
        std::io::ErrorKind::NotADirectory => {
            anyhow::anyhow!("{DIR_NOT_A_DIRECTORY_PREFIX}该路径不是目录：{display_target}")
        }
        _ => anyhow::Error::new(err).context(format!("读取目录失败：{display_target}")),
    })?;

    let scan_cap = limit.saturating_mul(10).max(20_000);
    let mut visible: Vec<(String, PathBuf, bool)> = Vec::new();
    let mut hidden: Vec<(String, PathBuf, bool)> = Vec::new();
    let mut scan_capped = false;

    for item in read_dir {
        let Ok(entry) = item else {
            continue;
        };
        let os_name = entry.file_name();
        let Some(name_str) = os_name.to_str() else {
            continue;
        };
        if !valid_name(name_str) || name_str.contains('\u{FFFD}') {
            continue;
        }
        let is_hidden = is_local_dir_hidden(name_str, &entry);
        if is_hidden && !include_hidden {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let child_path = target_buf.join(name_str);
        let is_symlink = if ft.is_symlink() {
            match std::fs::metadata(&child_path) {
                Ok(meta) if meta.is_dir() => true,
                _ => continue,
            }
        } else if ft.is_dir() {
            false
        } else {
            continue;
        };

        if is_hidden {
            if hidden.len() >= scan_cap {
                scan_capped = true;
                if visible.len() >= scan_cap {
                    break;
                }
                continue;
            }
            hidden.push((name_str.to_owned(), child_path, is_symlink));
        } else {
            if visible.len() >= scan_cap {
                scan_capped = true;
                if !include_hidden || hidden.len() >= scan_cap {
                    break;
                }
                continue;
            }
            visible.push((name_str.to_owned(), child_path, is_symlink));
        }
    }

    let cmp_name = |a: &(String, PathBuf, bool), b: &(String, PathBuf, bool)| {
        a.0.to_lowercase()
            .cmp(&b.0.to_lowercase())
            .then_with(|| a.0.cmp(&b.0))
    };
    visible.sort_unstable_by(cmp_name);
    hidden.sort_unstable_by(cmp_name);

    let total_candidates = visible.len() + hidden.len();
    let truncated = scan_capped || total_candidates > limit;

    let mut entries = Vec::with_capacity(total_candidates.min(limit));
    for (name, child_path, is_symlink) in visible.into_iter().take(limit) {
        let readable = std::fs::read_dir(&child_path).is_ok();
        entries.push(HostDirEntry {
            path: format_local_dir_path(&child_path),
            name,
            is_symlink,
            is_hidden: false,
            readable,
        });
    }
    if include_hidden && entries.len() < limit {
        let remaining = limit - entries.len();
        for (name, child_path, is_symlink) in hidden.into_iter().take(remaining) {
            let readable = std::fs::read_dir(&child_path).is_ok();
            entries.push(HostDirEntry {
                path: format_local_dir_path(&child_path),
                name,
                is_symlink,
                is_hidden: true,
                readable,
            });
        }
    }

    let total_returned = entries.len();
    let parent_path = local_parent_path(&target_buf);

    Ok(HostDirListing {
        current_path: display_target,
        home_path,
        parent_path,
        quick_roots: local_quick_roots(),
        entries,
        truncated,
        total_returned,
        limit,
    })
}

pub async fn list_host_directories(
    target: &ResolvedTarget,
    path: Option<&str>,
    include_hidden: bool,
    limit: Option<usize>,
) -> Result<HostDirListing> {
    let effective_limit = clamp_host_dir_limit(limit);
    match &target.transport {
        TargetTransport::Local => {
            let owned_path = path.map(str::to_owned);
            tokio::task::spawn_blocking(move || {
                list_local_directories_sync(owned_path, include_hidden, effective_limit)
            })
            .await
            .context("列举本机目录任务异常中断。")?
        }
        TargetTransport::Wsl { .. } | TargetTransport::Ssh(_) => {
            let requested_arg = prepare_remote_dir_arg(path)?;
            let include_hidden_flag = if include_hidden { "1" } else { "0" };
            let limit_str = effective_limit.to_string();
            let (code, stdout, stderr) = run_remote_shell(
                &target.transport,
                REMOTE_LIST_HOST_DIRS_SCRIPT,
                &[&requested_arg, include_hidden_flag, &limit_str],
                None,
                HOST_DIR_CMD_TIMEOUT,
            )
            .await
            .map_err(|err| ssh::wrap_preserving_host_key(err, "读取远端目录失败"))?;

            if code != 0 {
                return Err(map_remote_dir_exit_error(code, &requested_arg, &stderr));
            }
            parse_remote_dir_listing(&stdout, effective_limit)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_is_literal_and_does_not_replace_or_move_into_a_target() {
        use std::{fs, process::Command};

        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&directory).unwrap();
        let mv = |from, to, is_dir| {
            Command::new("sh")
                .current_dir(&directory)
                .args(["-c", &rename_command(from, to, is_dir)])
                .status()
                .unwrap()
                .code()
        };
        let source = "./-don't expand $HOME";
        let target = "./new 'name' #";
        fs::write(directory.join(source), "original").unwrap();
        fs::write(directory.join(target), "existing").unwrap();
        assert_eq!(mv(source, target, false), Some(4));
        assert_eq!(
            fs::read_to_string(directory.join(target)).unwrap(),
            "existing"
        );
        assert_eq!(mv(source, "./moved 'file'", false), Some(0));
        assert_eq!(
            fs::read_to_string(directory.join("moved 'file'")).unwrap(),
            "original"
        );
        fs::create_dir(directory.join("from")).unwrap();
        fs::create_dir(directory.join("into")).unwrap();
        assert_eq!(mv("./from", "./into", true), Some(4));
        assert!(!directory.join("into/from").exists());
        assert_eq!(mv("./from", "./renamed folder", true), Some(0));
        assert!(directory.join("renamed folder").is_dir());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("missing", directory.join("dangling")).unwrap();
            assert_eq!(mv("./moved 'file'", "./dangling", false), Some(4));
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn paths_are_relative_to_project() {
        let path = ProjectPath::new("/test/a #", "src/a%20 b.txt").unwrap();
        assert_eq!(path.root, "file:///test/a%20%23");
        assert_eq!(path.parts, ["src", "a%20 b.txt"]);
        for invalid in [
            "/etc",
            "../etc",
            "src/../test",
            "src//test",
            "src/",
            "foo\n",
        ] {
            assert!(ProjectPath::new("/test/a", invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn lists_direct_children_without_symlinks() {
        let dir = Url::parse("file:///test/a%20%23").unwrap();
        let listing = json!({ "entries": [
            { "uri": "file:///test/a%20%23/b%25.txt", "fileType": FILE },
            { "uri": "file:///test/a%20%23/src", "fileType": DIR },
            { "uri": "file:///test/a%20%23/link", "fileType": "FILE_TYPE_SYMLINK" },
            { "uri": "file:///test/other", "fileType": FILE },
            { "uri": "file:///test/a%20%23/src/nested", "fileType": FILE },
        ] });
        assert_eq!(
            entries(&dir, &listing).unwrap(),
            [
                Entry {
                    name: "src".into(),
                    directory: true
                },
                Entry {
                    name: "b%.txt".into(),
                    directory: false
                },
            ]
        );
    }

    #[test]
    fn handles_windows_drive_project_paths_and_entries() {
        let path = ProjectPath::new(r"D:\code\my app", "src/main.rs").unwrap();
        assert_eq!(path.root, "file:///D:/code/my%20app");
        assert_eq!(path.parts, ["src", "main.rs"]);
        assert!(ProjectPath::new(r"D:\code", r"src\main.rs").is_err());

        let dir = Url::parse("file:///D:/").unwrap();
        let listing = json!({ "entries": [
            { "uri": "file:///d%3A/README.md", "fileType": FILE },
            { "uri": "file:///D:/code", "fileType": DIR },
            { "uri": "file:///D:/code/nested.txt", "fileType": FILE },
        ] });
        assert_eq!(
            entries(&dir, &listing).unwrap(),
            [
                Entry {
                    name: "code".into(),
                    directory: true
                },
                Entry {
                    name: "README.md".into(),
                    directory: false
                },
            ]
        );
    }

    #[test]
    fn rejects_binary_and_oversize_edits() {
        assert!(check_text("你好\r\nhello\t!").is_ok());
        assert_eq!(check_text("a\0").unwrap_err().to_string(), "notText");
        assert_eq!(
            check_text(&"a".repeat(MAX_FILE + 1))
                .unwrap_err()
                .to_string(),
            "fileTooLarge"
        );
    }

    #[test]
    fn wsl_unc_path_translation_and_guards() {
        assert_eq!(
            wsl_path_to_windows_unc("Ubuntu-24.04", "/home/alice/my project/src/main.rs").unwrap(),
            r"\\wsl.localhost\Ubuntu-24.04\home\alice\my project\src\main.rs"
        );
        assert_eq!(
            wsl_path_to_windows_unc("Debian", "/").unwrap(),
            r"\\wsl.localhost\Debian\"
        );
        assert_eq!(
            wsl_path_to_windows_unc("Ubuntu", "/var//log/./app.log").unwrap(),
            r"\\wsl.localhost\Ubuntu\var\log\app.log"
        );
        assert!(wsl_path_to_windows_unc("Ubuntu", "/home/../etc/passwd").is_err());
        assert!(wsl_path_to_windows_unc("Ubuntu", "relative/path").is_err());
        assert!(wsl_path_to_windows_unc("../bad", "/home/alice").is_err());
        assert!(wsl_path_to_windows_unc("", "/home/alice").is_err());

        assert_eq!(
            windows_explorer_launch("D:/code/my app/main.rs").unwrap(),
            WindowsExplorerLaunch::SelectRawArg(r#"/select,"D:\code\my app\main.rs""#.into())
        );
        // Trailing backslash on non-root directory must be stripped so \" does not escape closing quote
        assert_eq!(
            windows_explorer_launch(r"D:\code\my app\").unwrap(),
            WindowsExplorerLaunch::SelectRawArg(r#"/select,"D:\code\my app""#.into())
        );
        assert_eq!(
            windows_explorer_launch(r"\\wsl.localhost\Ubuntu-24.04\home\alice\app\").unwrap(),
            WindowsExplorerLaunch::SelectRawArg(
                r#"/select,"\\wsl.localhost\Ubuntu-24.04\home\alice\app""#.into()
            )
        );
        // Root paths open directly without /select,"...\"
        assert_eq!(
            windows_explorer_launch(r"c:/").unwrap(),
            WindowsExplorerLaunch::OpenRootDir(r"C:\".into())
        );
        assert_eq!(
            windows_explorer_launch(r"\\wsl.localhost\Debian\").unwrap(),
            WindowsExplorerLaunch::OpenRootDir(r"\\wsl.localhost\Debian\".into())
        );
        assert!(windows_explorer_launch(r#"C:\bad"quote"#).is_err());
        assert!(windows_explorer_launch(r"C:\proj\..\secret").is_err());
    }

    #[test]
    fn rejects_traversal_and_flag_injection_in_project_root_and_local_openers() {
        // normalize_project_root explicitly rejects .. segments
        assert!(normalize_project_root("/home/me/proj").is_ok());
        assert!(normalize_project_root(r"D:\code\app").is_ok());
        for bad_root in [
            "/home/me/proj/../../etc",
            r"C:\proj\..\..\secret",
            "../relative",
            "-flag",
            "",
        ] {
            assert!(
                normalize_project_root(bad_root).is_err(),
                "expected error for project root {bad_root:?}"
            );
        }

        // validate_local_absolute_path accepts POSIX, Windows drive, and UNC absolute paths only
        assert!(validate_local_absolute_path("/home/me/file.rs").is_ok());
        assert!(validate_local_absolute_path("/").is_ok());
        assert!(validate_local_absolute_path(r"C:\Users\me\file.rs").is_ok());
        assert!(validate_local_absolute_path("D:/code/app/").is_ok());
        assert!(validate_local_absolute_path(r"\\wsl.localhost\Ubuntu\home\me").is_ok());
        for bad_local in [
            "",
            "-n",
            "--remote=evil",
            "relative/file.rs",
            "/home/me/proj/../../etc/passwd",
            r"C:\proj\..\..\secret",
            r"\\wsl.localhost\Ubuntu\home\..\etc",
            r"\\onlyserver",
            "//network/share",
            "/bad\npath",
        ] {
            assert!(
                validate_local_absolute_path(bad_local).is_err(),
                "expected error for local path {bad_local:?}"
            );
            assert!(
                build_editor_plan(EditorKind::Zed, "zed", None, bad_local, Some(1), None).is_err(),
                "build_editor_plan should reject {bad_local:?}"
            );
        }
    }

    #[test]
    fn external_editor_plans_cover_ide_variants_and_wsl() {
        let cursor = build_editor_plan(
            EditorKind::Cursor,
            "cursor",
            None,
            "/work/app/src/main.rs",
            Some(42),
            Some(7),
        )
        .unwrap();
        assert_eq!(cursor.program, "cursor");
        assert_eq!(cursor.args, ["--goto", "/work/app/src/main.rs:42:7"]);

        let vscode_wsl = build_editor_plan(
            EditorKind::VsCode,
            "code.cmd",
            Some("Ubuntu-24.04"),
            "/home/dev/repo/lib.rs",
            Some(10),
            None,
        )
        .unwrap();
        assert_eq!(
            vscode_wsl.args,
            [
                "--remote",
                "wsl+Ubuntu-24.04",
                "--goto",
                "/home/dev/repo/lib.rs:10"
            ]
        );

        let windsurf = build_editor_plan(
            EditorKind::Windsurf,
            "windsurf",
            None,
            "/work/README.md",
            None,
            None,
        )
        .unwrap();
        assert_eq!(windsurf.args, ["/work/README.md"]);

        let zed_wsl = build_editor_plan(
            EditorKind::Zed,
            "zed.exe",
            Some("Ubuntu"),
            "/home/dev/repo/main.rs",
            Some(5),
            Some(2),
        )
        .unwrap();
        assert_eq!(
            zed_wsl.args,
            [r"\\wsl.localhost\Ubuntu\home\dev\repo\main.rs:5:2"]
        );

        assert!(parse_editor_preference("auto").is_ok());
        assert!(parse_editor_preference("cursor").is_ok());
        assert!(parse_editor_preference("vscode").is_ok());
        assert!(parse_editor_preference("zed").is_ok());
        assert!(parse_editor_preference("windsurf").is_ok());
        assert!(parse_editor_preference("sh").is_err());
    }

    #[test]
    fn parses_rg_json_and_grep_outputs_safely() {
        let rg_out = concat!(
            "{\"type\":\"begin\",\"data\":{}}\n",
            "{\"type\":\"match\",\"data\":{\"path\":{\"text\":\"./src\\\\main.rs\"},\"lines\":{\"text\":\"你好 alpha alpha\\n\"},\"line_number\":7,\"submatches\":[{\"start\":7,\"end\":12},{\"start\":13,\"end\":18}]}}\n",
            "{\"type\":\"match\",\"data\":{\"path\":{\"text\":\"../escape.rs\"},\"lines\":{\"text\":\"alpha\\n\"},\"line_number\":1,\"submatches\":[{\"start\":0,\"end\":5}]}}\n"
        );
        let parsed = parse_rg_json_output(rg_out, 10);
        assert_eq!(
            parsed,
            vec![
                WorkspaceSearchMatch {
                    path: "src/main.rs".into(),
                    line: 7,
                    column: 4,
                    preview: "你好 alpha alpha".into(),
                    root_path: None,
                    root_label: None,
                },
                WorkspaceSearchMatch {
                    path: "src/main.rs".into(),
                    line: 7,
                    column: 10,
                    preview: "你好 alpha alpha".into(),
                    root_path: None,
                    root_label: None,
                },
            ]
        );

        let grep_out = "./src/app.ts:12:  const Hello = 'hello';\n../bad.ts:1:hello\n";
        let grep_matches = parse_grep_output(grep_out, "hello", false, false, 10);
        assert_eq!(grep_matches.len(), 2);
        assert_eq!(grep_matches[0].path, "src/app.ts");
        assert_eq!(grep_matches[0].line, 12);
        assert_eq!(grep_matches[0].column, 9);
        assert_eq!(grep_matches[1].column, 18);
    }

    #[test]
    fn replace_literal_handles_case_sensitivity_and_unicode() {
        let (out, count) = replace_literal("Foo foo FOO bar", "foo", "baz", true);
        assert_eq!(out, "Foo baz FOO bar");
        assert_eq!(count, 1);

        let (out_ci, count_ci) = replace_literal("Foo foo FOO bar", "foo", "baz", false);
        assert_eq!(out_ci, "baz baz baz bar");
        assert_eq!(count_ci, 3);

        let (out_uni, count_uni) = replace_literal("你好世界 你好", "你好", "您好", false);
        assert_eq!(out_uni, "您好世界 您好");
        assert_eq!(count_uni, 2);
    }

    #[tokio::test]
    async fn local_list_search_and_replace_respect_ignores_and_boundaries() {
        let root = std::env::temp_dir().join(format!("agd-files-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(root.join("target/debug")).unwrap();

        std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), "needle\n").unwrap();
        std::fs::write(root.join("target/debug/out.txt"), "needle\n").unwrap();
        std::fs::write(root.join("README.md"), "# Hello Needle\n").unwrap();
        std::fs::write(
            root.join("src/lib.rs"),
            "let a = \"needle\";\nlet b = \"NEEDLE\";\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                root.join("src/lib.rs"),
                std::fs::Permissions::from_mode(0o751),
            )
            .unwrap();
        }
        std::fs::write(root.join("src/bin.dat"), b"needle\0binary").unwrap();

        let target = ResolvedTarget {
            host: ssh::local_host(),
            transport: TargetTransport::Local,
        };
        let project = root.to_string_lossy().into_owned();

        let files = list_all_files_local(&root, 2000).unwrap();
        assert_eq!(files, vec!["README.md", "src/bin.dat", "src/lib.rs"]);

        let capped = list_all_files_local(&root, 1).unwrap();
        assert_eq!(capped.len(), 1);

        let fallback = search_local_fallback(&root, "needle", false, 50).unwrap();
        assert_eq!(fallback.len(), 3);
        assert!(fallback.iter().all(|m| m.path != "src/bin.dat"));

        let matches = search_workspace(&target, &project, "needle", true, false, 50)
            .await
            .unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].path, "src/lib.rs");
        assert_eq!(matches[0].line, 1);

        // Traversal path must be rejected
        let bad = replace_in_workspace(
            &target,
            &project,
            "needle",
            "pin",
            Some(vec!["../outside.txt".into()]),
            true,
        )
        .await;
        assert!(bad.is_err());

        // Safe replace inside workspace
        let res = replace_in_workspace(&target, &project, "needle", "pin", None, false)
            .await
            .unwrap();
        assert_eq!(res.files_changed, 2);
        assert_eq!(res.replacements, 3);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(root.join("src/lib.rs"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o751);
        }
        let res_json = serde_json::to_value(&res).unwrap();
        assert_eq!(res_json["filesChanged"], 2);
        assert_eq!(res_json["replacements"], 3);
        let match_json = serde_json::to_value(&matches[0]).unwrap();
        assert_eq!(match_json["path"], "src/lib.rs");
        assert_eq!(match_json["line"], 1);
        assert!(match_json.get("column").is_some());
        assert!(match_json.get("preview").is_some());
        assert_eq!(
            std::fs::read_to_string(root.join("src/lib.rs")).unwrap(),
            "let a = \"pin\";\nlet b = \"pin\";\n"
        );
        assert_eq!(
            std::fs::read(root.join("src/bin.dat")).unwrap(),
            b"needle\0binary"
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn ssh_targets_return_friendly_errors_for_local_openers() {
        let ssh_target = ResolvedTarget {
            host: ssh::Host {
                alias: "prod".into(),
                label: "prod".into(),
                kind: ssh::TargetKind::Ssh,
                hostname: "10.0.0.1".into(),
                user: "alice".into(),
                port: 22,
                wsl_distro: None,
                auth_method: Some(ssh::AuthMethod::Password),
                private_key_path: None,
                has_password: true,
                has_passphrase: false,
            },
            transport: TargetTransport::Ssh(Box::new(ssh::SshSettings {
                host: ssh::local_host(),
                auth: ssh::ResolvedAuth::Password {
                    password: Some("x".into()),
                },
                expected_host_key: None,
            })),
        };
        assert!(
            reveal_in_explorer(&ssh_target, "/home/alice/app")
                .await
                .is_err()
        );
        assert!(
            open_in_external_editor(
                &ssh_target,
                "/home/alice/app/main.rs",
                Some(1),
                None,
                "auto"
            )
            .await
            .is_err()
        );

        let local_target = ResolvedTarget {
            host: ssh::local_host(),
            transport: TargetTransport::Local,
        };
        for bad in [
            "/home/me/proj/../../etc/passwd",
            r"C:\proj\..\..\secret",
            "-rf",
            "--help",
            "relative/path.rs",
        ] {
            assert!(reveal_in_explorer(&local_target, bad).await.is_err());
            assert!(
                open_in_external_editor(&local_target, bad, Some(1), None, "zed")
                    .await
                    .is_err()
            );
        }
    }

    #[test]
    fn remote_dir_script_is_single_line_and_shell_safe() {
        assert!(!REMOTE_LIST_HOST_DIRS_SCRIPT.contains('\n'));
        assert!(!REMOTE_LIST_HOST_DIRS_SCRIPT.contains('\r'));
        assert!(!REMOTE_LIST_HOST_DIRS_SCRIPT.contains('\''));
        assert!(!REMOTE_LIST_HOST_DIRS_SCRIPT.contains("\\\\"));
        assert!(REMOTE_LIST_HOST_DIRS_SCRIPT.starts_with("CDPATH=;"));
    }

    #[test]
    fn parse_remote_dir_listing_discards_noise_and_filters_invalid_names() {
        let noisy_stdout = concat!(
            "Welcome to Ubuntu 24.04!\n.bashrc banner noise\n",
            "\0__AGD_DIR_START__\0",
            "H\t/home/alice/\0",
            "C\t/home/alice//projects/\0",
            "D\t0\t1\t-dash dir\0",
            "D\t1\t1\t中文 项目\0",
            "D\t0\t0\tlocked\0",
            "D\t0\t1\t.hidden\0",
            "D\t0\t1\t..dotdot\0",
            "D\t0\t1\tbad\u{FFFD}utf8\0",
            "D\t0\t1\tbad\tcontrol\0",
            "D\t0\t1\tbad\nnewline\0",
            "D\t0\t1\t..\0",
            "D\t0\t1\t.\0",
            "D\t0\t1\ta/b\0",
            "D\t0\t1\tAlpha\0",
        );

        let listing = parse_remote_dir_listing(noisy_stdout, 1000).unwrap();
        assert_eq!(listing.home_path, "/home/alice");
        assert_eq!(listing.current_path, "/home/alice/projects");
        assert_eq!(listing.parent_path.as_deref(), Some("/home/alice"));
        assert_eq!(listing.quick_roots, vec!["/"]);
        assert!(!listing.truncated);
        assert_eq!(listing.limit, 1000);
        assert_eq!(listing.total_returned, listing.entries.len());

        // Visible sorted first (case-insensitive), then hidden sorted
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["-dash dir", "Alpha", "locked", "中文 项目", "..dotdot", ".hidden"]
        );

        let zh_entry = listing.entries.iter().find(|e| e.name == "中文 项目").unwrap();
        assert_eq!(zh_entry.path, "/home/alice/projects/中文 项目");
        assert!(zh_entry.is_symlink);
        assert!(!zh_entry.is_hidden);
        assert!(zh_entry.readable);

        let locked = listing.entries.iter().find(|e| e.name == "locked").unwrap();
        assert!(!locked.readable);

        let hidden = listing.entries.iter().find(|e| e.name == ".hidden").unwrap();
        assert!(hidden.is_hidden);

        // Verify camelCase JSON contract matches frontend expectations
        let json = serde_json::to_value(&listing).unwrap();
        assert_eq!(json["currentPath"], "/home/alice/projects");
        assert_eq!(json["homePath"], "/home/alice");
        assert_eq!(json["parentPath"], "/home/alice");
        assert_eq!(json["quickRoots"], json!(["/"]));
        assert_eq!(json["truncated"], false);
        assert_eq!(json["totalReturned"], 6);
        assert_eq!(json["limit"], 1000);
        assert_eq!(json["entries"][3]["isSymlink"], true);
        assert_eq!(json["entries"][3]["isHidden"], false);
        assert_eq!(json["entries"][3]["readable"], true);

        // Missing sentinel fails cleanly
        assert!(parse_remote_dir_listing("no sentinel here", 100).is_err());

        // Root directory has parent_path = None
        let root_stdout = "\0__AGD_DIR_START__\0H\t/root\0C\t/\0D\t0\t1\tetc\0";
        let root_listing = parse_remote_dir_listing(root_stdout, 100).unwrap();
        assert_eq!(root_listing.current_path, "/");
        assert_eq!(root_listing.parent_path, None);
        assert_eq!(root_listing.entries[0].path, "/etc");
    }

    #[test]
    fn parse_remote_dir_listing_handles_truncation_and_exit_codes() {
        let exact = concat!(
            "\0__AGD_DIR_START__\0H\t/home/u\0C\t/home/u\0",
            "D\t0\t1\ta\0D\t0\t1\tb\0"
        );
        let res_exact = parse_remote_dir_listing(exact, 2).unwrap();
        assert!(!res_exact.truncated);
        assert_eq!(res_exact.total_returned, 2);

        let flagged = concat!(
            "\0__AGD_DIR_START__\0H\t/home/u\0C\t/home/u\0",
            "D\t0\t1\ta\0D\t0\t1\tb\0T\t1\0"
        );
        let res_flagged = parse_remote_dir_listing(flagged, 2).unwrap();
        assert!(res_flagged.truncated);
        assert_eq!(res_flagged.total_returned, 2);

        // Extra entry beyond limit also marks truncated on Rust side
        let overflow = concat!(
            "\0__AGD_DIR_START__\0H\t/home/u\0C\t/home/u\0",
            "D\t0\t1\ta\0D\t0\t1\tb\0D\t0\t1\tc\0"
        );
        let res_overflow = parse_remote_dir_listing(overflow, 2).unwrap();
        assert!(res_overflow.truncated);
        assert_eq!(res_overflow.total_returned, 2);

        assert!(
            map_remote_dir_exit_error(20, "/missing", "")
                .to_string()
                .starts_with(DIR_NOT_FOUND_PREFIX)
        );
        assert!(
            map_remote_dir_exit_error(21, "/file.txt", "")
                .to_string()
                .starts_with(DIR_NOT_A_DIRECTORY_PREFIX)
        );
        assert!(
            map_remote_dir_exit_error(22, "/root", "")
                .to_string()
                .starts_with(DIR_PERMISSION_DENIED_PREFIX)
        );
        assert!(
            map_remote_dir_exit_error(1, "/x", "boom")
                .to_string()
                .contains("boom")
        );
    }

    #[test]
    fn host_dir_input_validation_rejects_injection_control_and_oversize_paths() {
        assert_eq!(prepare_remote_dir_arg(None).unwrap(), "");
        assert_eq!(prepare_remote_dir_arg(Some("  ")).unwrap(), "");
        assert_eq!(prepare_remote_dir_arg(Some("~")).unwrap(), "~");
        assert_eq!(prepare_remote_dir_arg(Some("~/")).unwrap(), "~");
        assert_eq!(
            prepare_remote_dir_arg(Some("~/work//app///")).unwrap(),
            "~/work/app"
        );
        assert_eq!(
            prepare_remote_dir_arg(Some("///var//log///")).unwrap(),
            "/var/log"
        );
        assert_eq!(prepare_remote_dir_arg(Some("///")).unwrap(), "/");

        assert_eq!(clamp_host_dir_limit(None), DEFAULT_HOST_DIR_LIMIT);
        assert_eq!(clamp_host_dir_limit(Some(0)), DEFAULT_HOST_DIR_LIMIT);
        assert_eq!(clamp_host_dir_limit(Some(50)), 50);
        assert_eq!(clamp_host_dir_limit(Some(99_999)), MAX_HOST_DIR_LIMIT);

        let too_long = format!("/{}", "a".repeat(MAX_HOST_DIR_PATH_BYTES));
        for bad in [
            "relative/dir",
            "-rf",
            "--exec=id",
            "C:\\Users\\me",
            "/bad\0null",
            "/bad\nline",
            "/bad\ttab",
            too_long.as_str(),
        ] {
            assert!(
                prepare_remote_dir_arg(Some(bad)).is_err(),
                "expected rejection for {bad:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn remote_posix_script_runs_end_to_end_with_special_names_symlinks_truncation_and_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("agd-sh-dir-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("alpha")).unwrap();
        std::fs::create_dir_all(root.join("中文 空间")).unwrap();
        std::fs::create_dir_all(root.join("-dash 'quoted' $HOME")).unwrap();
        std::fs::create_dir_all(root.join(".hidden_dir")).unwrap();
        std::fs::create_dir_all(root.join("..double_dot")).unwrap();
        std::fs::create_dir_all(root.join("noexec/inside")).unwrap();
        std::fs::write(root.join("plain.txt"), "hello").unwrap();
        std::os::unix::fs::symlink(root.join("alpha"), root.join("link_to_alpha")).unwrap();
        std::os::unix::fs::symlink(root.join("plain.txt"), root.join("link_to_file")).unwrap();
        std::os::unix::fs::symlink(root.join("nonexistent"), root.join("dangling_link")).unwrap();

        let is_root = unsafe { libc::geteuid() == 0 };
        if !is_root {
            std::fs::set_permissions(root.join("noexec"), std::fs::Permissions::from_mode(0o000))
                .unwrap();
        }

        let run_script = |target_arg: &str, inc_hidden: &str, limit: &str| {
            let cmd_str = build_sh_command(
                REMOTE_LIST_HOST_DIRS_SCRIPT,
                &[target_arg, inc_hidden, limit],
            );
            std::process::Command::new("sh")
                .env("HOME", &root)
                .env("CDPATH", "/tmp")
                .args(["-c", &cmd_str])
                .output()
                .unwrap()
        };

        let root_str = root.to_string_lossy().into_owned();

        // 1. Default ($HOME), hidden excluded
        let out = run_script("", "0", "100");
        assert_eq!(out.status.code(), Some(0));
        let listing = parse_remote_dir_listing(&String::from_utf8_lossy(&out.stdout), 100).unwrap();
        assert!(!listing.truncated);
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "-dash 'quoted' $HOME",
                "alpha",
                "link_to_alpha",
                "noexec",
                "中文 空间",
            ]
        );
        assert!(
            listing
                .entries
                .iter()
                .find(|e| e.name == "link_to_alpha")
                .unwrap()
                .is_symlink
        );
        if !is_root {
            assert!(
                !listing
                    .entries
                    .iter()
                    .find(|e| e.name == "noexec")
                    .unwrap()
                    .readable
            );
        }

        // 2. Hidden included: .hidden_dir and ..double_dot appear, . and .. do not
        let out_hidden = run_script("~", "1", "100");
        assert_eq!(out_hidden.status.code(), Some(0));
        let listing_hidden =
            parse_remote_dir_listing(&String::from_utf8_lossy(&out_hidden.stdout), 100).unwrap();
        assert!(!listing_hidden.truncated);
        let hidden_names: Vec<&str> = listing_hidden
            .entries
            .iter()
            .filter(|e| e.is_hidden)
            .map(|e| e.name.as_str())
            .collect();
        assert_eq!(hidden_names, vec!["..double_dot", ".hidden_dir"]);

        // 3. Exact limit vs limit + 1 truncation across visible + hidden loops
        // There are 5 visible dirs and 2 hidden dirs (total 7).
        let out_exact_visible = run_script(&root_str, "0", "5");
        assert_eq!(out_exact_visible.status.code(), Some(0));
        let exact_visible =
            parse_remote_dir_listing(&String::from_utf8_lossy(&out_exact_visible.stdout), 5)
                .unwrap();
        assert!(!exact_visible.truncated);
        assert_eq!(exact_visible.total_returned, 5);

        // Same limit=5 with include_hidden=1: the 6th entry (first hidden dir) triggers truncation
        let out_cross_trunc = run_script(&root_str, "1", "5");
        assert_eq!(out_cross_trunc.status.code(), Some(0));
        let cross_trunc =
            parse_remote_dir_listing(&String::from_utf8_lossy(&out_cross_trunc.stdout), 5).unwrap();
        assert!(cross_trunc.truncated);
        assert_eq!(cross_trunc.total_returned, 5);

        // Exact total 7 with include_hidden=1: NOT truncated
        let out_exact_all = run_script(&root_str, "1", "7");
        assert_eq!(out_exact_all.status.code(), Some(0));
        let exact_all =
            parse_remote_dir_listing(&String::from_utf8_lossy(&out_exact_all.stdout), 7).unwrap();
        assert!(!exact_all.truncated);
        assert_eq!(exact_all.total_returned, 7);

        // 4. Entering symlink directory preserves logical path (pwd -L)
        let out_sym = run_script("~/link_to_alpha", "0", "100");
        assert_eq!(out_sym.status.code(), Some(0));
        let sym_listing =
            parse_remote_dir_listing(&String::from_utf8_lossy(&out_sym.stdout), 100).unwrap();
        assert!(sym_listing.current_path.ends_with("/link_to_alpha"));

        // 5. Semantic exit codes: 20 not found, 21 file & dangling symlink, 22 noexec & child under noexec
        assert_eq!(
            run_script(&format!("{root_str}/does_not_exist"), "0", "10")
                .status
                .code(),
            Some(20)
        );
        assert_eq!(
            run_script(&format!("{root_str}/plain.txt"), "0", "10")
                .status
                .code(),
            Some(21)
        );
        assert_eq!(
            run_script(&format!("{root_str}/dangling_link"), "0", "10")
                .status
                .code(),
            Some(21)
        );
        if !is_root {
            assert_eq!(
                run_script(&format!("{root_str}/noexec"), "0", "10")
                    .status
                    .code(),
                Some(22)
            );
            assert_eq!(
                run_script(&format!("{root_str}/noexec/inside"), "0", "10")
                    .status
                    .code(),
                Some(22)
            );
            std::fs::set_permissions(root.join("noexec"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn list_host_directories_local_supports_symlinks_hidden_truncation_and_permissions() {
        let root =
            std::env::temp_dir().join(format!("agd-local-dir-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("beta")).unwrap();
        std::fs::create_dir_all(root.join("Alpha")).unwrap();
        std::fs::create_dir_all(root.join(".secret")).unwrap();
        std::fs::create_dir_all(root.join("noexec/child")).unwrap();
        std::fs::write(root.join("note.txt"), "hi").unwrap();

        #[cfg(unix)]
        let is_root = unsafe { libc::geteuid() == 0 };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::os::unix::fs::symlink(root.join("beta"), root.join("beta_link")).unwrap();
            std::os::unix::fs::symlink(root.join("missing"), root.join("broken_link")).unwrap();
            if !is_root {
                std::fs::set_permissions(
                    root.join("noexec"),
                    std::fs::Permissions::from_mode(0o000),
                )
                .unwrap();
            }
        }

        let target = ResolvedTarget {
            host: ssh::local_host(),
            transport: TargetTransport::Local,
        };
        let root_str = format_local_dir_path(&lexical_normalize_local_path(&root));

        // 1. Visible only
        let listing = list_host_directories(&target, Some(&root_str), false, Some(100))
            .await
            .unwrap();
        assert_eq!(listing.current_path, root_str);
        assert!(!listing.quick_roots.is_empty());
        assert!(!listing.truncated);
        assert!(listing.entries.iter().all(|e| !e.is_hidden));
        assert!(listing.entries.iter().any(|e| e.name == "Alpha"));
        assert!(listing.entries.iter().any(|e| e.name == "beta"));
        assert!(!listing.entries.iter().any(|e| e.name == "note.txt"));

        #[cfg(unix)]
        {
            let link = listing
                .entries
                .iter()
                .find(|e| e.name == "beta_link")
                .unwrap();
            assert!(link.is_symlink);
            assert!(link.readable);
            assert!(!listing.entries.iter().any(|e| e.name == "broken_link"));

            // Lexical normalization preserves symlink path without calling canonicalize
            let link_path = format!("{root_str}/beta_link");
            let inside_link = list_host_directories(&target, Some(&link_path), false, Some(100))
                .await
                .unwrap();
            assert_eq!(inside_link.current_path, link_path);
            assert_eq!(inside_link.parent_path.as_deref(), Some(root_str.as_str()));

            // Dangling symlink returns DIR_NOT_A_DIRECTORY
            let dangling_err = list_host_directories(
                &target,
                Some(&format!("{root_str}/broken_link")),
                false,
                Some(10),
            )
            .await
            .unwrap_err()
            .to_string();
            assert!(dangling_err.starts_with(DIR_NOT_A_DIRECTORY_PREFIX));

            // Permission denied on dir and on child under noexec parent
            if !is_root {
                assert!(
                    !listing
                        .entries
                        .iter()
                        .find(|e| e.name == "noexec")
                        .unwrap()
                        .readable
                );
                let perm_err = list_host_directories(
                    &target,
                    Some(&format!("{root_str}/noexec")),
                    false,
                    Some(10),
                )
                .await
                .unwrap_err()
                .to_string();
                assert!(perm_err.starts_with(DIR_PERMISSION_DENIED_PREFIX));

                let parent_perm_err = list_host_directories(
                    &target,
                    Some(&format!("{root_str}/noexec/child")),
                    false,
                    Some(10),
                )
                .await
                .unwrap_err()
                .to_string();
                assert!(parent_perm_err.starts_with(DIR_PERMISSION_DENIED_PREFIX));
            }
        }

        // 2. Include hidden & truncation check
        let with_hidden = list_host_directories(&target, Some(&root_str), true, Some(100))
            .await
            .unwrap();
        assert!(!with_hidden.truncated);
        assert!(
            with_hidden
                .entries
                .iter()
                .any(|e| e.name == ".secret" && e.is_hidden)
        );

        let capped = list_host_directories(&target, Some(&root_str), true, Some(2))
            .await
            .unwrap();
        assert!(capped.truncated);
        assert_eq!(capped.total_returned, 2);
        assert_eq!(capped.entries.len(), 2);
        assert!(capped.entries.iter().all(|e| !e.is_hidden));

        // 3. Not found & file errors
        let missing_err = list_host_directories(
            &target,
            Some(&format!("{root_str}/definitely_missing")),
            false,
            Some(10),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(missing_err.starts_with(DIR_NOT_FOUND_PREFIX));

        let file_err = list_host_directories(
            &target,
            Some(&format!("{root_str}/note.txt")),
            false,
            Some(10),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(file_err.starts_with(DIR_NOT_A_DIRECTORY_PREFIX));

        // 4. Reject control characters and relative paths
        assert!(
            list_host_directories(&target, Some("relative/path"), false, None)
                .await
                .is_err()
        );
        assert!(
            list_host_directories(&target, Some("/bad\0path"), false, None)
                .await
                .is_err()
        );

        #[cfg(unix)]
        if !is_root {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(root.join("noexec"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
