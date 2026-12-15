use crate::{
    chat::{workspace_path_from_uri, workspace_uri},
    remote::Remote,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::{Value, json};
use url::Url;

const MAX_FILE: usize = 2 * 1024 * 1024;
const DIR: &str = "FILE_TYPE_DIRECTORY";
const FILE: &str = "FILE_TYPE_FILE";

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    directory: bool,
}

struct ProjectPath {
    root: String,
    parts: Vec<String>,
}

fn valid_name(name: &str) -> bool {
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
mv -nT -- "$1" "$2"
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
}
