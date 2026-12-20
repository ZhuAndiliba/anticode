use crate::{
    files::{IGNORED_DIRS, build_sh_command, normalize_project_root, valid_name},
    ssh::{self, ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::{
    collections::{HashSet, VecDeque},
    path::Path,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, sync::Mutex, time::timeout};

const MAX_SCOPES: usize = 16;
const INDEX_TTL: Duration = Duration::from_secs(120);
const INDEX_FAILURE_TTL: Duration = Duration::from_secs(30);
const INDEX_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_INDEX_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESULTS: usize = 80;

const FIND_CANDIDATES: &str = r#"
cd -- "$1" || exit 2
[ -r . ] && [ -x . ] || exit 2
find . \( -type d \( -name .git -o -name node_modules -o -name target -o -name dist -o -name .next -o -name __pycache__ -o -name .venv \) -prune \) -o \
  \( -type d -o -type f \) -exec sh -c '
    for path do
      [ "$path" = . ] && continue
      if [ -d "$path" ]; then kind=d; elif [ -f "$path" ]; then kind=f; else continue; fi
      printf "%s%s\000" "$kind" "${path#./}"
    done
  ' sh {} + 2>/dev/null
status=$?
[ "$status" -le 1 ] || exit "$status"
if command -v git >/dev/null 2>&1; then
  {
    git ls-files --others --ignored --exclude-standard --directory -z 2>/dev/null
    git ls-files --cached --ignored --exclude-standard -z 2>/dev/null
  } | xargs -0 sh -c 'for path do printf "i%s\000" "$path"; done' sh
fi
if command -v rg >/dev/null 2>&1; then
  {
    rg --files --hidden --no-messages --null \
      -g '!.git/' -g '!node_modules/' -g '!target/' -g '!dist/' -g '!.next/' -g '!__pycache__/' -g '!.venv/' \
      . 2>/dev/null
    [ "$?" -le 1 ] && printf ".\000"
  } | xargs -0 sh -c 'for path do if [ "$path" = . ]; then printf "r\000"; else printf "r%s\000" "${path#./}"; fi; done' sh
fi
exit 0
"#;

#[derive(Debug)]
struct TransientScanError;

impl std::fmt::Display for TransientScanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("File index connection interrupted")
    }
}
impl std::error::Error for TransientScanError {}

#[derive(Debug)]
struct IndexTimeout;

impl std::fmt::Display for IndexTimeout {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Timed out indexing project files")
    }
}
impl std::error::Error for IndexTimeout {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCandidate {
    pub path: String,
    pub directory: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
}

impl FileCandidate {
    fn single(path: String, directory: bool) -> Self {
        Self {
            path,
            directory,
            root_path: None,
            root_label: None,
            relative_path: None,
        }
    }
}

struct IndexedCandidate {
    item: FileCandidate,
    lower: String,
}

struct FileIndex(Vec<IndexedCandidate>);
type CachedIndex = Result<Arc<FileIndex>, Arc<str>>;
type Slot = Arc<Mutex<Option<(Instant, CachedIndex)>>>;

#[derive(Default)]
pub struct FileCandidateCache {
    scopes: Mutex<VecDeque<((String, String), Slot)>>,
}

impl FileCandidateCache {
    async fn slot(&self, host: &str, root: &str) -> Slot {
        let mut scopes = self.scopes.lock().await;
        if let Some(position) = scopes.iter().position(|((h, p), _)| h == host && p == root) {
            let scope = scopes.remove(position).expect("position from scopes");
            let slot = scope.1.clone();
            scopes.push_front(scope);
            return slot;
        }
        let slot = Arc::new(Mutex::new(None));
        scopes.push_front(((host.to_owned(), root.to_owned()), slot.clone()));
        scopes.truncate(MAX_SCOPES);
        slot
    }

    async fn get_index(
        &self,
        host: &str,
        project: &str,
        refresh: bool,
        target: impl Future<Output = Result<ResolvedTarget>>,
        scan_timeout: Duration,
    ) -> Result<Arc<FileIndex>> {
        let root = normalize_project_root(project)?;
        let started = Instant::now();
        let slot = self.slot(host, &root).await;
        let index = {
            let mut cached = slot.lock().await;
            if let Some((built, index)) = cached.as_ref()
                && (if refresh {
                    *built >= started
                } else {
                    built.elapsed()
                        < if index.is_ok() {
                            INDEX_TTL
                        } else {
                            INDEX_FAILURE_TTL
                        }
                })
            {
                index.clone()
            } else {
                let result = timeout(scan_timeout, async {
                    let target = target.await.context(TransientScanError)?;
                    scan(&target, root).await
                })
                .await
                .map_err(|_| IndexTimeout.into())
                .and_then(|result| result);
                let cacheable = !result
                    .as_ref()
                    .is_err_and(|err| err.is::<TransientScanError>() || err.is::<IndexTimeout>());
                let index = result
                    .map(Arc::new)
                    .map_err(|err| Arc::<str>::from(format!("{err:#}")));
                *cached = cacheable.then(|| (Instant::now(), index.clone()));
                index
            }
        }
        .map_err(|err| anyhow::anyhow!("{err}"))?;
        Ok(index)
    }

    pub async fn search(
        &self,
        host: &str,
        project: &str,
        query: String,
        refresh: bool,
        target: impl Future<Output = Result<ResolvedTarget>>,
    ) -> Result<Vec<FileCandidate>> {
        self.search_with_timeout(host, project, query, refresh, target, INDEX_TIMEOUT)
            .await
    }

    pub async fn list_file_paths(
        &self,
        host: &str,
        project: &str,
        limit: usize,
        target: impl Future<Output = Result<ResolvedTarget>>,
    ) -> Result<(Vec<String>, bool)> {
        let index = self
            .get_index(host, project, false, target, INDEX_TIMEOUT)
            .await?;
        let mut paths = Vec::with_capacity(index.0.len().min(limit));
        let mut truncated = false;
        for entry in &index.0 {
            if entry.item.directory {
                continue;
            }
            if paths.len() >= limit {
                truncated = true;
                break;
            }
            paths.push(entry.item.path.clone());
        }
        Ok((paths, truncated))
    }

    pub async fn search_multi(
        &self,
        host: &str,
        roots: &[String],
        query: String,
        refresh: bool,
        target: ResolvedTarget,
    ) -> Result<Vec<FileCandidate>> {
        if roots.is_empty() {
            return Ok(Vec::new());
        }
        if roots.len() == 1 {
            let target_clone = target.clone();
            return self
                .search(host, &roots[0], query, refresh, async move { Ok(target_clone) })
                .await;
        }
        let labels = crate::workspaces::build_root_labels(roots);
        let mut root_indices: Vec<(String, String, Arc<FileIndex>)> = Vec::with_capacity(roots.len());
        let mut last_err: Option<anyhow::Error> = None;

        for (root, label) in roots.iter().zip(labels.iter()) {
            let target_clone = target.clone();
            match self
                .get_index(
                    host,
                    root,
                    refresh,
                    async move { Ok(target_clone) },
                    INDEX_TIMEOUT,
                )
                .await
            {
                Ok(index) => root_indices.push((root.clone(), label.clone(), index)),
                Err(err) => last_err = Some(err),
            }
        }
        if root_indices.is_empty()
            && let Some(err) = last_err
        {
            return Err(err);
        }
        tokio::task::spawn_blocking(move || search_multi_indices(&root_indices, &query))
            .await
            .context("File search worker panicked")
    }

    async fn search_with_timeout(
        &self,
        host: &str,
        project: &str,
        query: String,
        refresh: bool,
        target: impl Future<Output = Result<ResolvedTarget>>,
        scan_timeout: Duration,
    ) -> Result<Vec<FileCandidate>> {
        let index = self
            .get_index(host, project, refresh, target, scan_timeout)
            .await?;
        tokio::task::spawn_blocking(move || index.search(&query))
            .await
            .context("File search worker panicked")
    }
}

impl FileIndex {
    fn new(mut entries: Vec<FileCandidate>) -> Self {
        entries.sort_unstable_by(|a, b| a.path.cmp(&b.path));
        entries.dedup_by(|a, b| a.path == b.path);
        Self(
            entries
                .into_iter()
                .map(|item| IndexedCandidate {
                    lower: item.path.to_lowercase(),
                    item,
                })
                .collect(),
        )
    }

    fn search(&self, raw_query: &str) -> Vec<FileCandidate> {
        let query = raw_query.trim().replace('\\', "/");
        let (folder, term) = match query.rsplit_once('/') {
            Some(("", term)) => (Some(""), term),
            Some((dir, term)) => match self.folder(dir) {
                Some(folder) => (Some(folder), term),
                None if term.is_empty() => return Vec::new(),
                None => (None, query.as_str()),
            },
            _ if query.is_empty() => (Some(""), ""),
            _ => (None, query.as_str()),
        };
        let lowered = term.to_lowercase();
        let term = lowered.as_str();
        let lower_folder = folder
            .filter(|folder| !folder.is_empty())
            .map(|folder| format!("{}/", folder.to_lowercase()));
        let mut matches = self
            .0
            .iter()
            .filter_map(|entry| {
                let parent = entry
                    .item
                    .path
                    .rsplit_once('/')
                    .map_or("", |(parent, _)| parent);
                if let Some(folder) = folder
                    && folder != parent
                    && (term.is_empty()
                        || (!folder.is_empty()
                            && !parent
                                .strip_prefix(folder)
                                .is_some_and(|p| p.starts_with('/'))))
                {
                    return None;
                }
                let path = lower_folder
                    .as_deref()
                    .and_then(|folder| entry.lower.strip_prefix(folder))
                    .unwrap_or(&entry.lower);
                let base = path.rsplit('/').next().unwrap_or_default();
                let score = if term.is_empty() {
                    i64::from(entry.item.directory)
                } else if base == term {
                    800
                } else if base.starts_with(term) {
                    700
                } else if let Some(offset) = base.find(term) {
                    600 - offset.min(100) as i64
                } else if let Some(offset) = path.find(term) {
                    450 - offset.min(100) as i64
                } else if let Some(span) = subsequence_span(base, term) {
                    300 - span.min(150) as i64
                } else {
                    150 - subsequence_span(path, term)?.min(150) as i64
                };
                Some((score, &entry.item))
            })
            .collect::<Vec<_>>();
        let compare = |a: &(i64, &FileCandidate), b: &(i64, &FileCandidate)| {
            b.0.cmp(&a.0).then_with(|| {
                if term.is_empty() {
                    a.1.path.cmp(&b.1.path)
                } else {
                    a.1.path
                        .len()
                        .cmp(&b.1.path.len())
                        .then(a.1.path.cmp(&b.1.path))
                }
            })
        };
        if matches.len() > MAX_RESULTS {
            matches.select_nth_unstable_by(MAX_RESULTS, compare);
            matches.truncate(MAX_RESULTS);
        }
        matches.sort_unstable_by(compare);
        matches.into_iter().map(|(_, item)| item.clone()).collect()
    }

    fn folder(&self, path: &str) -> Option<&str> {
        if let Ok(index) = self
            .0
            .binary_search_by(|entry| entry.item.path.as_str().cmp(path))
            && self.0[index].item.directory
        {
            return Some(&self.0[index].item.path);
        }
        let lower = path.to_lowercase();
        let mut matches = self
            .0
            .iter()
            .filter(|entry| entry.item.directory && entry.lower == lower);
        let only = matches.next()?;
        matches.next().is_none().then_some(&only.item.path)
    }
}

fn search_multi_indices(
    roots: &[(String, String, Arc<FileIndex>)],
    raw_query: &str,
) -> Vec<FileCandidate> {
    let query = raw_query.trim().replace('\\', "/");
    let query_lower = query.to_lowercase();

    // If query is empty, expose root directories first followed by top-level entries across roots.
    if query.is_empty() {
        let mut results = Vec::new();
        for (root_path, label, _) in roots {
            results.push(FileCandidate {
                path: label.clone(),
                directory: true,
                root_path: Some(root_path.clone()),
                root_label: Some(label.clone()),
                relative_path: Some(String::new()),
            });
        }
        let per_root_cap = (MAX_RESULTS.saturating_sub(results.len()) / roots.len().max(1)).max(8);
        for (root_path, label, index) in roots {
            for item in index.search("").into_iter().take(per_root_cap) {
                results.push(FileCandidate {
                    path: format!("{label}/{}", item.path),
                    directory: item.directory,
                    root_path: Some(root_path.clone()),
                    root_label: Some(label.clone()),
                    relative_path: Some(item.path),
                });
                if results.len() >= MAX_RESULTS {
                    return results;
                }
            }
        }
        return results;
    }

    // Check if the query explicitly targets a specific root via `<label>/...`.
    let mut prefix_matched = false;
    let mut scored: Vec<(i64, usize, FileCandidate)> = Vec::new();
    for (root_idx, (root_path, label, index)) in roots.iter().enumerate() {
        let label_lower = label.to_lowercase();
        let prefix = format!("{label_lower}/");
        if let Some(sub_query) = query_lower.strip_prefix(&prefix) {
            prefix_matched = true;
            for (rank, item) in index.search(sub_query).into_iter().enumerate() {
                scored.push((
                    1000 - rank as i64,
                    root_idx,
                    FileCandidate {
                        path: format!("{label}/{}", item.path),
                        directory: item.directory,
                        root_path: Some(root_path.clone()),
                        root_label: Some(label.clone()),
                        relative_path: Some(item.path),
                    },
                ));
            }
        }
    }
    if prefix_matched {
        scored.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then(a.1.cmp(&b.1))
                .then(a.2.path.cmp(&b.2.path))
        });
        scored.truncate(MAX_RESULTS);
        return scored.into_iter().map(|(_, _, item)| item).collect();
    }

    // General query across all roots: also score root folders matching the query.
    for (root_idx, (root_path, label, index)) in roots.iter().enumerate() {
        let label_lower = label.to_lowercase();
        if label_lower == query_lower {
            scored.push((
                900,
                root_idx,
                FileCandidate {
                    path: label.clone(),
                    directory: true,
                    root_path: Some(root_path.clone()),
                    root_label: Some(label.clone()),
                    relative_path: Some(String::new()),
                },
            ));
        } else if label_lower.starts_with(&query_lower) {
            scored.push((
                750,
                root_idx,
                FileCandidate {
                    path: label.clone(),
                    directory: true,
                    root_path: Some(root_path.clone()),
                    root_label: Some(label.clone()),
                    relative_path: Some(String::new()),
                },
            ));
        }
        for (rank, item) in index.search(&query).into_iter().enumerate() {
            let base_lower = item
                .path
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .to_lowercase();
            let bonus = if base_lower == query_lower {
                800
            } else if base_lower.starts_with(&query_lower) {
                700
            } else if base_lower.contains(&query_lower) {
                600
            } else {
                450
            };
            scored.push((
                bonus - (rank as i64 * 2),
                root_idx,
                FileCandidate {
                    path: format!("{label}/{}", item.path),
                    directory: item.directory,
                    root_path: Some(root_path.clone()),
                    root_label: Some(label.clone()),
                    relative_path: Some(item.path),
                },
            ));
        }
    }

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then(a.2.path.len().cmp(&b.2.path.len()))
            .then(a.1.cmp(&b.1))
            .then(a.2.path.cmp(&b.2.path))
    });
    scored.truncate(MAX_RESULTS);
    scored.into_iter().map(|(_, _, item)| item).collect()
}

fn subsequence_span(text: &str, query: &str) -> Option<usize> {
    let mut chars = query.chars();
    let mut next = chars.next()?;
    let mut start = None;
    for (index, ch) in text.char_indices() {
        if ch == next {
            let first = *start.get_or_insert(index);
            match chars.next() {
                Some(ch) => next = ch,
                None => return Some(index - first),
            }
        }
    }
    None
}

fn scan_local(
    root: &Path,
    ignores: &HashSet<String>,
    visible: Option<&HashSet<String>>,
    deadline: Instant,
) -> Result<FileIndex> {
    let mut entries = Vec::new();
    let mut bytes = 0;
    let mut queue = vec![(root.to_owned(), String::new())];
    while let Some((path, parent)) = queue.pop() {
        ensure!(Instant::now() < deadline, IndexTimeout);
        let children = match std::fs::read_dir(path) {
            Ok(children) => children,
            Err(err) if parent.is_empty() => return Err(err).context("Opening project directory"),
            Err(_) => continue,
        };
        for child in children.flatten() {
            ensure!(Instant::now() < deadline, IndexTimeout);
            let name = child.file_name();
            let Some(name) = name.to_str().filter(|name| valid_name(name)) else {
                continue;
            };
            let Ok(kind) = child.file_type() else {
                continue;
            };
            if !(kind.is_file() || kind.is_dir() && !IGNORED_DIRS.contains(&name)) {
                continue;
            }
            let path = if parent.is_empty() {
                name.to_owned()
            } else {
                format!("{parent}/{name}")
            };
            if ignores.contains(&path) {
                continue;
            }
            if kind.is_file() && visible.is_some_and(|files| !files.contains(&path)) {
                continue;
            }
            bytes += path.len() + 2;
            ensure!(
                bytes <= MAX_INDEX_BYTES,
                "Project file index exceeds the size limit"
            );
            if kind.is_dir() {
                queue.push((child.path(), path.clone()));
            }
            entries.push(FileCandidate::single(path, kind.is_dir()));
        }
    }
    Ok(FileIndex::new(entries))
}

fn parse_candidates(output: &[u8]) -> FileIndex {
    let ignores = ignored_paths(
        output
            .split(|b| *b == 0)
            .filter_map(|r| r.strip_prefix(b"i")),
    );
    let visible = output.split(|b| *b == 0).any(|r| r == b"r").then(|| {
        ignored_paths(
            output
                .split(|b| *b == 0)
                .filter_map(|r| r.strip_prefix(b"r")),
        )
    });
    FileIndex::new(
        output
            .split(|b| *b == 0)
            .filter_map(|record| {
                let (&kind, path) = record.split_first()?;
                let path = std::str::from_utf8(path).ok()?;
                if !matches!(kind, b'd' | b'f')
                    || !path.split('/').all(valid_name)
                    || is_ignored(path, &ignores)
                {
                    return None;
                }
                if kind == b'f' && visible.as_ref().is_some_and(|files| !files.contains(path)) {
                    return None;
                }
                Some(FileCandidate::single(path.to_owned(), kind == b'd'))
            })
            .collect(),
    )
}

fn ignored_paths<'a>(records: impl Iterator<Item = &'a [u8]>) -> HashSet<String> {
    records
        .filter_map(|bytes| {
            let path = std::str::from_utf8(bytes).ok()?.trim_end_matches('/');
            (!path.is_empty()).then(|| path.to_owned())
        })
        .collect()
}

fn is_ignored(mut path: &str, ignores: &HashSet<String>) -> bool {
    loop {
        if ignores.contains(path) {
            return true;
        }
        let Some((parent, _)) = path.rsplit_once('/') else {
            return false;
        };
        path = parent;
    }
}

async fn local_ignores(root: &Path) -> Result<HashSet<String>> {
    let mut ignores = HashSet::new();
    for args in [
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ][..],
        &[
            "ls-files",
            "--cached",
            "--ignored",
            "--exclude-standard",
            "-z",
        ][..],
    ] {
        let Ok(mut child) = hidden_command("git")
            .args(args)
            .current_dir(root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
        else {
            break;
        };
        let mut output = Vec::new();
        child
            .stdout
            .take()
            .context("Missing git stdout")?
            .take((MAX_INDEX_BYTES + 1) as u64)
            .read_to_end(&mut output)
            .await?;
        ensure!(
            output.len() <= MAX_INDEX_BYTES,
            "Project file index exceeds the size limit"
        );
        if !child.wait().await?.success() {
            break;
        }
        ignores.extend(ignored_paths(output.split(|b| *b == 0)));
    }
    Ok(ignores)
}

async fn local_visible_files(root: &Path) -> Result<Option<HashSet<String>>> {
    let mut command = hidden_command("rg");
    command.args(["--files", "--hidden", "--no-messages", "--null"]);
    for dir in IGNORED_DIRS {
        command.arg("-g").arg(format!("!{dir}/"));
    }
    let Ok(mut child) = command
        .arg(".")
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    else {
        return Ok(None);
    };
    let mut output = Vec::new();
    child
        .stdout
        .take()
        .context("Missing rg stdout")?
        .take((MAX_INDEX_BYTES + 1) as u64)
        .read_to_end(&mut output)
        .await?;
    ensure!(
        output.len() <= MAX_INDEX_BYTES,
        "Project file index exceeds the size limit"
    );
    if !matches!(child.wait().await?.code(), Some(0..=1)) {
        return Ok(None);
    }
    Ok(Some(
        ignored_paths(output.split(|b| *b == 0).map(|path| {
            path.strip_prefix(b"./")
                .or_else(|| path.strip_prefix(b".\\"))
                .unwrap_or(path)
        }))
        .into_iter()
        .map(|path| {
            if cfg!(windows) {
                path.replace('\\', "/")
            } else {
                path
            }
        })
        .collect(),
    ))
}

async fn scan(target: &ResolvedTarget, root: String) -> Result<FileIndex> {
    let output = match &target.transport {
        TargetTransport::Local => {
            let deadline = Instant::now() + INDEX_TIMEOUT;
            let (ignores, visible) = tokio::try_join!(
                local_ignores(Path::new(&root)),
                local_visible_files(Path::new(&root))
            )?;
            return tokio::task::spawn_blocking(move || {
                scan_local(Path::new(&root), &ignores, visible.as_ref(), deadline)
            })
            .await
            .context("File index worker panicked")?;
        }
        TargetTransport::Wsl { distro } => {
            let mut child = hidden_command("wsl.exe")
                .args([
                    "-d",
                    distro,
                    "--exec",
                    "sh",
                    "-c",
                    FIND_CANDIDATES,
                    "agd",
                    &root,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .context("Launching WSL file index")?;
            let mut output = Vec::new();
            child
                .stdout
                .take()
                .context("Missing WSL stdout")?
                .take((MAX_INDEX_BYTES + 1) as u64)
                .read_to_end(&mut output)
                .await?;
            ensure!(
                output.len() <= MAX_INDEX_BYTES,
                "Project file index exceeds the size limit"
            );
            ensure!(child.wait().await?.success(), "WSL file indexing failed");
            output
        }
        TargetTransport::Ssh(settings) => {
            let mut pooled = ssh::open_pooled_session(settings)
                .await
                .context(TransientScanError)?;
            let channel = &mut pooled.channel;
            channel
                .exec(true, build_sh_command(FIND_CANDIDATES, &[&root]))
                .await
                .context(TransientScanError)?;
            let mut output = Vec::new();
            let mut status = None;
            while let Some(event) = channel.wait().await {
                match event {
                    russh::ChannelMsg::Data { data } => {
                        if output.len() + data.len() > MAX_INDEX_BYTES {
                            let _ = channel.close().await;
                            anyhow::bail!("Project file index exceeds the size limit");
                        }
                        output.extend_from_slice(&data);
                    }
                    russh::ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                    russh::ChannelMsg::Close | russh::ChannelMsg::Failure => break,
                    _ => {}
                }
            }
            ensure!(status.is_some(), TransientScanError);
            ensure!(status == Some(0), "SSH file indexing failed");
            output
        }
    };
    tokio::task::spawn_blocking(move || parse_candidates(&output))
        .await
        .context("File index worker panicked")
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(std::path::PathBuf);

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("agd-file-candidates-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn write(&self, path: &str) {
            let path = self.0.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn file_candidates_rank_before_limiting_and_browse_direct_children() {
        let root = Fixture::new();
        for i in 0..2200 {
            root.write(&format!("a/filler-{i:04}.txt"));
        }
        root.write("z 中文/目标 unique-target.ts");
        root.write("z 中文/sub/another-target.ts");
        std::fs::create_dir(root.0.join("z 中文/empty")).unwrap();
        let index = scan_local(
            &root.0,
            &HashSet::new(),
            None,
            Instant::now() + INDEX_TIMEOUT,
        )
        .unwrap();
        assert_eq!(index.0.len(), 2206);
        assert_eq!(index.search("filler").len(), MAX_RESULTS);
        assert_eq!(
            index.search("unique-target")[0].path,
            "z 中文/目标 unique-target.ts"
        );
        assert_eq!(index.search("unqt")[0].path, "z 中文/目标 unique-target.ts");
        let children = index.search("z 中文/");
        assert_eq!(
            children
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            ["z 中文/empty", "z 中文/sub", "z 中文/目标 unique-target.ts",]
        );
        assert!(children[0].directory);
        assert!(index.search("z 中文/empty/").is_empty());
        assert!(index.search("missing/").is_empty());
        assert_eq!(
            index.search("z 中文/another-target")[0].path,
            "z 中文/sub/another-target.ts"
        );
        assert!(index.search("z 中文/filler").is_empty());
    }

    #[test]
    fn local_index_obeys_expired_deadline() {
        let root = Fixture::new();
        let result = scan_local(&root.0, &HashSet::new(), None, Instant::now());
        assert!(matches!(result, Err(err) if err.is::<IndexTimeout>() && err.to_string().contains("Timed out")));
    }

    #[tokio::test]
    async fn candidate_index_caches_failure_until_refresh() {
        let cache = FileCandidateCache::default();
        let root = Fixture::new();
        let missing = root.0.join("missing");
        let project = missing.to_str().unwrap();
        let result = cache
            .search("host", project, "a".into(), false, async {
                Ok(ResolvedTarget {
                    transport: TargetTransport::Local,
                    host: ssh::local_host(),
                })
            })
            .await;
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Opening project directory")
        );
        let result = cache
            .search("host", project, "b".into(), false, async {
                panic!("cached failure should prevent a rescan")
            })
            .await;
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Opening project directory")
        );
        root.write("missing/b.txt");
        let refreshed = cache
            .search("host", project, "b".into(), true, async {
                Ok(ResolvedTarget {
                    transport: TargetTransport::Local,
                    host: ssh::local_host(),
                })
            })
            .await
            .unwrap();
        assert_eq!(refreshed[0].path, "b.txt");
    }

    #[tokio::test]
    async fn candidate_index_does_not_cache_target_resolution_failures() {
        let cache = FileCandidateCache::default();
        let root = Fixture::new();
        let project = root.0.to_str().unwrap();
        root.write("b.txt");
        assert!(
            cache
                .search("host", project, "b".into(), false, async {
                    anyhow::bail!("Connection refused")
                })
                .await
                .is_err()
        );
        let results = cache
            .search("host", project, "b".into(), false, async {
                Ok(ResolvedTarget {
                    transport: TargetTransport::Local,
                    host: ssh::local_host(),
                })
            })
            .await
            .unwrap();
        assert_eq!(results[0].path, "b.txt");
    }

    #[tokio::test]
    async fn candidate_index_retries_immediately_after_timeout() {
        let cache = FileCandidateCache::default();
        let root = Fixture::new();
        root.write("retry.txt");
        let project = root.0.to_str().unwrap();
        let error = cache.search_with_timeout(
            "host", project, "retry".into(), false, std::future::pending(), Duration::ZERO,
        ).await.unwrap_err();
        assert!(error.to_string().contains("Timed out indexing project files"));
        let results = cache.search("host", project, "retry".into(), false, async {
            Ok(ResolvedTarget {
                transport: TargetTransport::Local,
                host: ssh::local_host(),
            })
        }).await.unwrap();
        assert_eq!(results[0].path, "retry.txt");
    }

    #[tokio::test]
    async fn file_candidate_cache_refreshes_and_isolates_host_and_project() {
        let cache = FileCandidateCache::default();
        let root = Fixture::new();
        let other = Fixture::new();
        root.write("before.txt");
        let target = || async {
            Ok(ResolvedTarget {
                host: ssh::local_host(),
                transport: TargetTransport::Local,
            })
        };
        let project = root.0.to_str().unwrap();
        assert_eq!(
            cache
                .search("host", project, "before".into(), false, target())
                .await
                .unwrap()
                .len(),
            1
        );
        std::fs::remove_file(root.0.join("before.txt")).unwrap();
        root.write("after.txt");
        assert!(
            cache
                .search("host", project, "after".into(), false, async {
                    panic!("should not rescan")
                })
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            cache
                .search("other", project, "after".into(), false, target())
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            cache
                .search(
                    "host",
                    other.0.to_str().unwrap(),
                    "before".into(),
                    false,
                    target()
                )
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            cache
                .search("host", project, "after".into(), true, target())
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            cache
                .search("host", project, "before".into(), false, async {
                    panic!("should not rescan")
                })
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_file_candidates_use_same_names_and_ignores_as_local() {
        let root = Fixture::new();
        assert!(
            std::process::Command::new("git")
                .args(["init", "--quiet"])
                .current_dir(&root.0)
                .status()
                .unwrap()
                .success()
        );
        root.write(".gitignore");
        std::fs::write(root.0.join(".gitignore"), "ignored.txt\n").unwrap();
        root.write("ignored.txt");
        root.write(".ignore");
        std::fs::write(root.0.join(".ignore"), "rg-ignored.txt\n").unwrap();
        root.write("rg-ignored.txt");
        root.write("含 空格/子文件.txt");
        root.write("node_modules/package/index.ts");
        root.write("dist");
        root.write("target");
        std::fs::create_dir(root.0.join("empty")).unwrap();
        std::os::unix::fs::symlink("含 空格", root.0.join("symlink")).unwrap();
        let output = std::process::Command::new("sh")
            .args(["-c", FIND_CANDIDATES, "agd"])
            .arg(&root.0)
            .output()
            .unwrap();
        assert!(output.status.success());
        let remote = parse_candidates(&output.stdout);
        let ignores = local_ignores(&root.0).await.unwrap();
        let visible = local_visible_files(&root.0).await.unwrap();
        let local = scan_local(
            &root.0,
            &ignores,
            visible.as_ref(),
            Instant::now() + INDEX_TIMEOUT,
        )
        .unwrap();
        assert!(
            local
                .search("ignored.txt")
                .iter()
                .all(|file| file.path != "ignored.txt")
        );
        if visible.is_some() {
            assert!(local.search("rg-ignored.txt").is_empty());
        }
        assert_eq!(remote.search("dist")[0].path, "dist");
        assert_eq!(remote.search("target")[0].path, "target");
        let items = |index: FileIndex| {
            index
                .0
                .into_iter()
                .map(|entry| entry.item)
                .collect::<Vec<_>>()
        };
        assert_eq!(items(remote), items(local));
    }

    #[cfg(unix)]
    #[test]
    fn remote_index_uses_find_when_rg_fails() {
        use std::os::unix::fs::PermissionsExt;
        let root = Fixture::new();
        root.write("visible.txt");
        let bin = Fixture::new();
        bin.write("rg");
        let rg = bin.0.join("rg");
        std::fs::write(&rg, "#!/bin/sh\nprintf './other.txt\\000'\nexit 2\n").unwrap();
        std::fs::set_permissions(rg, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = std::env::join_paths(
            std::iter::once(bin.0.clone())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        let output = std::process::Command::new("sh")
            .args(["-c", FIND_CANDIDATES, "agd"])
            .arg(&root.0)
            .env("PATH", path)
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            parse_candidates(&output.stdout).search("visible")[0].path,
            "visible.txt"
        );
    }

    #[cfg(unix)]
    #[test]
    fn remote_index_preserves_results_when_find_hits_unreadable_subdirectory() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let root = Fixture::new();
        root.write("accessible.txt");
        root.write("unreadable/hidden.txt");
        let unreadable = root.0.join("unreadable");
        if std::fs::metadata(&unreadable).unwrap().uid() == 0 {
            return;
        }
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o000)).unwrap();
        let raw = std::process::Command::new("find")
            .arg(&root.0)
            .output()
            .unwrap();
        let output = std::process::Command::new("sh")
            .args(["-c", FIND_CANDIDATES, "agd"])
            .arg(&root.0)
            .output()
            .unwrap();
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(raw.status.code(), Some(1));
        assert!(output.status.success());
        let index = parse_candidates(&output.stdout);
        assert_eq!(index.search("accessible")[0].path, "accessible.txt");
        assert!(index.search("hidden").is_empty());
    }

    #[test]
    fn multi_root_candidates_prefix_labels_and_support_root_drilldown() {
        let web = Arc::new(FileIndex::new(vec![
            FileCandidate::single("src".into(), true),
            FileCandidate::single("src/App.tsx".into(), false),
            FileCandidate::single("package.json".into(), false),
        ]));
        let api = Arc::new(FileIndex::new(vec![
            FileCandidate::single("src".into(), true),
            FileCandidate::single("src/main.rs".into(), false),
            FileCandidate::single("package.json".into(), false),
        ]));
        let roots = vec![
            ("/code/web".to_owned(), "web".to_owned(), web),
            ("/code/api".to_owned(), "api".to_owned(), api),
        ];

        // General search merges across both roots with unambiguous labels
        let pkg = search_multi_indices(&roots, "package.json");
        let paths: Vec<&str> = pkg.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(paths, vec!["web/package.json", "api/package.json"]);
        assert_eq!(pkg[0].root_path.as_deref(), Some("/code/web"));
        assert_eq!(pkg[0].relative_path.as_deref(), Some("package.json"));
        assert_eq!(pkg[1].root_path.as_deref(), Some("/code/api"));

        // Root prefix drilldown narrows to only that root
        let api_src = search_multi_indices(&roots, "api/src/");
        assert_eq!(api_src.len(), 1);
        assert_eq!(api_src[0].path, "api/src/main.rs");
        assert_eq!(api_src[0].root_label.as_deref(), Some("api"));
    }

    #[test]
    fn multi_root_candidates_handle_unicode_case_fold_byte_length_changes() {
        // U+0130 'İ' (2 bytes) lowercases to "i\u{0307}" (3 bytes); prefix stripping must never panic.
        let turkish = Arc::new(FileIndex::new(vec![
            FileCandidate::single("src".into(), true),
            FileCandidate::single("src/app.ts".into(), false),
        ]));
        let other = Arc::new(FileIndex::new(vec![FileCandidate::single(
            "readme.md".into(),
            false,
        )]));
        let roots = vec![
            ("/code/\u{0130}stanbul".to_owned(), "\u{0130}stanbul".to_owned(), turkish),
            ("/code/docs".to_owned(), "docs".to_owned(), other),
        ];

        let hits = search_multi_indices(&roots, "\u{0130}stanbul/src/");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "\u{0130}stanbul/src/app.ts");

        // Also when query already contains the 3-byte decomposed lowercase sequence
        let hits_decomposed = search_multi_indices(&roots, "i\u{0307}stanbul/app");
        assert_eq!(hits_decomposed.len(), 1);
        assert_eq!(hits_decomposed[0].path, "\u{0130}stanbul/src/app.ts");
    }
}
