use crate::{
    files::{IGNORED_DIRS, build_sh_command, normalize_project_root, valid_name},
    ssh::{self, ResolvedTarget, TargetTransport, hidden_command},
};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::{
    collections::VecDeque,
    path::Path,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, sync::Mutex, time::timeout};

const MAX_SCOPES: usize = 4;
const INDEX_TTL: Duration = Duration::from_secs(120);
const INDEX_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_INDEX_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESULTS: usize = 80;

const FIND_CANDIDATES: &str = r#"
cd -- "$1" || exit 2
find . \( -type d \( -name .git -o -name node_modules -o -name target -o -name dist -o -name .next -o -name __pycache__ -o -name .venv \) -prune \) -o \
  \( -type d -o -type f \) -exec sh -c '
    for path do
      [ "$path" = . ] && continue
      if [ -d "$path" ]; then kind=d; else kind=f; fi
      printf "%s%s\000" "$kind" "${path#./}"
    done
  ' sh {} +
"#;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCandidate {
    path: String,
    directory: bool,
}

struct IndexedCandidate {
    item: FileCandidate,
    lower: String,
}

struct FileIndex(Vec<IndexedCandidate>);
type Slot = Arc<Mutex<Option<(Instant, Arc<FileIndex>)>>>;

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

    pub async fn search(
        &self,
        host: &str,
        project: &str,
        query: String,
        refresh: bool,
        target: impl Future<Output = Result<ResolvedTarget>>,
    ) -> Result<Vec<FileCandidate>> {
        let root = normalize_project_root(project)?;
        let started = Instant::now();
        let slot = self.slot(host, &root).await;
        let index = {
            let mut cached = slot.lock().await;
            if let Some((built, index)) = cached.as_ref()
                && built.elapsed() < INDEX_TTL
                && (!refresh || *built >= started)
            {
                index.clone()
            } else {
                let index = Arc::new(scan(&target.await?, root).await?);
                *cached = Some((Instant::now(), index.clone()));
                index
            }
        };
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
                {
                    return None;
                }
                let base = entry.lower.rsplit('/').next().unwrap_or_default();
                let score = if term.is_empty() {
                    i64::from(entry.item.directory)
                } else if base == term {
                    800
                } else if base.starts_with(term) {
                    700
                } else if let Some(offset) = base.find(term) {
                    600 - offset.min(100) as i64
                } else if let Some(offset) = entry.lower.find(term) {
                    450 - offset.min(100) as i64
                } else if let Some(span) = subsequence_span(base, term) {
                    300 - span.min(150) as i64
                } else {
                    150 - subsequence_span(&entry.lower, term)?.min(150) as i64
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

fn scan_local(root: &Path) -> Result<FileIndex> {
    let mut entries = Vec::new();
    let mut bytes = 0;
    let mut queue = vec![(root.to_owned(), String::new())];
    while let Some((path, parent)) = queue.pop() {
        let children = match std::fs::read_dir(path) {
            Ok(children) => children,
            Err(err) if parent.is_empty() => return Err(err).context("Opening project directory"),
            Err(_) => continue,
        };
        for child in children.flatten() {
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
            bytes += path.len() + 2;
            ensure!(
                bytes <= MAX_INDEX_BYTES,
                "Project file index exceeds the size limit"
            );
            if kind.is_dir() {
                queue.push((child.path(), path.clone()));
            }
            entries.push(FileCandidate {
                path,
                directory: kind.is_dir(),
            });
        }
    }
    Ok(FileIndex::new(entries))
}

fn parse_candidates(output: &[u8]) -> FileIndex {
    FileIndex::new(
        output
            .split(|b| *b == 0)
            .filter_map(|record| {
                let (&kind, path) = record.split_first()?;
                let path = std::str::from_utf8(path).ok()?;
                if !matches!(kind, b'd' | b'f') || !path.split('/').all(valid_name) {
                    return None;
                }
                Some(FileCandidate {
                    path: path.to_owned(),
                    directory: kind == b'd',
                })
            })
            .collect(),
    )
}

async fn scan(target: &ResolvedTarget, root: String) -> Result<FileIndex> {
    let output = match &target.transport {
        TargetTransport::Local => {
            return tokio::task::spawn_blocking(move || scan_local(Path::new(&root)))
                .await
                .context("File index worker panicked")?;
        }
        TargetTransport::Wsl { distro } => timeout(INDEX_TIMEOUT, async {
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
            Ok::<_, anyhow::Error>(output)
        })
        .await
        .context("Timed out indexing WSL project")??,
        TargetTransport::Ssh(settings) => timeout(INDEX_TIMEOUT, async {
            let mut pooled = ssh::open_pooled_session(settings).await?;
            let channel = &mut pooled.channel;
            channel
                .exec(true, build_sh_command(FIND_CANDIDATES, &[&root]))
                .await?;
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
            ensure!(status == Some(0), "SSH file indexing failed");
            Ok::<_, anyhow::Error>(output)
        })
        .await
        .context("Timed out indexing SSH project")??,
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
        let index = scan_local(&root.0).unwrap();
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
    #[test]
    fn remote_file_candidates_use_same_names_and_ignores_as_local() {
        let root = Fixture::new();
        root.write(".gitignore");
        std::fs::write(root.0.join(".gitignore"), "ignored.txt\n").unwrap();
        root.write("ignored.txt");
        root.write("含 空格/子文件.txt");
        root.write("node_modules/package/index.ts");
        std::fs::create_dir(root.0.join("empty")).unwrap();
        std::os::unix::fs::symlink("含 空格", root.0.join("symlink")).unwrap();
        let output = std::process::Command::new("sh")
            .args(["-c", FIND_CANDIDATES, "agd"])
            .arg(&root.0)
            .output()
            .unwrap();
        assert!(output.status.success());
        let remote = parse_candidates(&output.stdout);
        let local = scan_local(&root.0).unwrap();
        let items = |index: FileIndex| {
            index
                .0
                .into_iter()
                .map(|entry| entry.item)
                .collect::<Vec<_>>()
        };
        assert_eq!(items(remote), items(local));
    }
}
