use crate::ssh::{self, AppSettings};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashMap, HashSet},
};
use uuid::Uuid;

pub type LegacyProjects = BTreeMap<String, Vec<String>>;
pub type HostWorkspacesMap = BTreeMap<String, Vec<Workspace>>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub primary_path: String,
    pub paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredWorkspaceEntry {
    LegacyPath(String),
    Workspace(RawWorkspace),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawWorkspace {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    primary_path: String,
    #[serde(default)]
    paths: Vec<String>,
}

/// Returns the last meaningful path segment for default workspace naming.
pub fn path_basename(raw_path: &str) -> String {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let cleaned = trimmed.trim_end_matches(['/', '\\']);
    if cleaned.is_empty() {
        return "/".to_owned();
    }
    // Windows drive root like "C:" after trimming slashes
    let bytes = cleaned.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return format!("{cleaned}/");
    }
    cleaned
        .rsplit(['/', '\\'])
        .find(|seg| !seg.is_empty())
        .unwrap_or(cleaned)
        .to_owned()
}

/// Deterministic ID for migrated legacy single-directory project entries.
pub fn legacy_workspace_id(path: &str) -> String {
    let key = ssh::normalize_project_path_key(path);
    // FNV-1a 64-bit hash — deterministic across runs & platforms.
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in key.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("ws-legacy-{hash:016x}")
}

/// Builds concise, unambiguous display labels for an ordered list of root paths.
/// Uses each path's basename by default and prepends parent segments only when basenames collide.
pub fn build_root_labels(paths: &[String]) -> Vec<String> {
    if paths.is_empty() {
        return Vec::new();
    }
    let split_segments: Vec<Vec<String>> = paths
        .iter()
        .map(|p| {
            let norm = p.replace('\\', "/");
            let trimmed = norm.trim_end_matches('/');
            if trimmed.is_empty() {
                vec!["/".to_owned()]
            } else {
                trimmed
                    .split('/')
                    .filter(|seg| !seg.is_empty())
                    .map(str::to_owned)
                    .collect()
            }
        })
        .collect();

    let mut depths: Vec<usize> = vec![1; paths.len()];
    let mut labels = Vec::with_capacity(paths.len());
    for (idx, segs) in split_segments.iter().enumerate() {
        let take = depths[idx].min(segs.len());
        labels.push(segs[segs.len().saturating_sub(take)..].join("/"));
    }

    // Disambiguate colliding labels by expanding parent segments.
    for _ in 0..8 {
        let mut buckets: HashMap<String, Vec<usize>> = HashMap::new();
        for (idx, label) in labels.iter().enumerate() {
            buckets.entry(label.to_lowercase()).or_default().push(idx);
        }
        let mut progressed = false;
        for indices in buckets.values() {
            if indices.len() <= 1 {
                continue;
            }
            for &idx in indices {
                if depths[idx] < split_segments[idx].len() {
                    depths[idx] += 1;
                    let segs = &split_segments[idx];
                    let take = depths[idx].min(segs.len());
                    labels[idx] = segs[segs.len().saturating_sub(take)..].join("/");
                    progressed = true;
                }
            }
        }
        if !progressed {
            break;
        }
    }

    // Final fallback suffix if two labels still collide.
    let mut seen: HashMap<String, usize> = HashMap::new();
    for label in &mut labels {
        let key = label.to_lowercase();
        let count = seen.entry(key).or_insert(0);
        *count += 1;
        if *count > 1 {
            *label = format!("{label} ({count})");
        }
    }

    labels
}

impl Workspace {
    /// Normalizes a workspace, deduplicating paths, guaranteeing `primary_path` is first in `paths`,
    /// and defaulting `name` to the basename of `primary_path`.
    pub fn normalize(
        id: Option<String>,
        name: Option<String>,
        primary_path: Option<String>,
        raw_paths: Vec<String>,
    ) -> Option<Self> {
        let mut deduped: Vec<String> = Vec::new();
        let mut seen_keys: Vec<String> = Vec::new();

        for raw in raw_paths {
            let key = ssh::normalize_project_path_key(&raw);
            if key.is_empty() || seen_keys.iter().any(|existing| existing == &key) {
                continue;
            }
            let cleaned = ssh::clean_project_path_for_storage(&raw);
            if cleaned.is_empty() {
                continue;
            }
            seen_keys.push(key);
            deduped.push(cleaned);
        }

        if let Some(raw_primary) = primary_path {
            let primary_key = ssh::normalize_project_path_key(&raw_primary);
            if !primary_key.is_empty() {
                if let Some(pos) = seen_keys.iter().position(|k| k == &primary_key) {
                    if pos > 0 {
                        let chosen = deduped.remove(pos);
                        let chosen_key = seen_keys.remove(pos);
                        deduped.insert(0, chosen);
                        seen_keys.insert(0, chosen_key);
                    }
                } else {
                    let cleaned = ssh::clean_project_path_for_storage(&raw_primary);
                    if !cleaned.is_empty() {
                        deduped.insert(0, cleaned);
                        seen_keys.insert(0, primary_key);
                    }
                }
            }
        }

        if deduped.is_empty() {
            return None;
        }

        let resolved_primary = deduped[0].clone();
        let resolved_name = name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| path_basename(&resolved_primary));
        let resolved_id = id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if deduped.len() == 1 {
                    legacy_workspace_id(&resolved_primary)
                } else {
                    Uuid::new_v4().to_string()
                }
            });

        Some(Self {
            id: resolved_id,
            name: resolved_name,
            primary_path: resolved_primary,
            paths: deduped,
        })
    }

    pub fn from_legacy_path(path: String) -> Option<Self> {
        let cleaned = ssh::clean_project_path_for_storage(&path);
        if cleaned.is_empty() {
            return None;
        }
        let id = legacy_workspace_id(&cleaned);
        let name = path_basename(&cleaned);
        Some(Self {
            id,
            name,
            primary_path: cleaned.clone(),
            paths: vec![cleaned],
        })
    }

    pub fn contains_path(&self, path: &str) -> bool {
        let target = ssh::normalize_project_path_key(path);
        if target.is_empty() {
            return false;
        }
        self.paths
            .iter()
            .any(|p| ssh::normalize_project_path_key(p) == target)
    }

    pub fn is_single_path(&self, path: &str) -> bool {
        self.paths.len() == 1 && self.contains_path(path)
    }

    pub fn path_keys(&self) -> Vec<String> {
        self.paths
            .iter()
            .map(|p| ssh::normalize_project_path_key(p))
            .filter(|k| !k.is_empty())
            .collect()
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WorkspaceStore {
    hosts: HostWorkspacesMap,
}

impl WorkspaceStore {
    pub fn from_map(hosts: HostWorkspacesMap) -> Self {
        let mut out = HostWorkspacesMap::new();
        for (host, items) in hosts {
            let host = host.trim();
            if host.is_empty() {
                continue;
            }
            let normalized = normalize_host_workspaces(items);
            if !normalized.is_empty() {
                out.insert(host.to_owned(), normalized);
            }
        }
        Self { hosts: out }
    }

    /// Loads `projects.json` transparently from either:
    /// - Legacy format: `{ "host": ["/path/a", "/path/b"] }`
    /// - Modern format: `{ "host": [{ "id": "...", "name": "...", "primaryPath": "...", "paths": [...] }] }`
    /// - Mixed entries per host.
    pub fn from_json_bytes(bytes: &[u8]) -> Result<Self> {
        let raw: BTreeMap<String, Vec<StoredWorkspaceEntry>> =
            serde_json::from_slice(bytes).context("Invalid projects.json")?;
        let mut hosts = HostWorkspacesMap::new();
        for (host, entries) in raw {
            let host = host.trim();
            if host.is_empty() {
                continue;
            }
            let mut converted = Vec::with_capacity(entries.len());
            for entry in entries {
                let maybe_ws = match entry {
                    StoredWorkspaceEntry::LegacyPath(p) => Workspace::from_legacy_path(p),
                    StoredWorkspaceEntry::Workspace(raw_ws) => Workspace::normalize(
                        Some(raw_ws.id),
                        Some(raw_ws.name),
                        Some(raw_ws.primary_path),
                        raw_ws.paths,
                    ),
                };
                if let Some(ws) = maybe_ws {
                    converted.push(ws);
                }
            }
            let normalized = normalize_host_workspaces(converted);
            if !normalized.is_empty() {
                hosts.insert(host.to_owned(), normalized);
            }
        }
        Ok(Self { hosts })
    }

    pub fn to_json_pretty(&self) -> Result<Vec<u8>> {
        serde_json::to_vec_pretty(&self.hosts).context("Failed to serialize projects.json")
    }

    pub fn hosts(&self) -> &HostWorkspacesMap {
        &self.hosts
    }

    pub fn list_host(&self, host: &str) -> Vec<Workspace> {
        self.hosts.get(host).cloned().unwrap_or_default()
    }

    pub fn find_workspace(&self, host: &str, workspace_id: &str) -> Option<&Workspace> {
        self.hosts
            .get(host)?
            .iter()
            .find(|ws| ws.id == workspace_id)
    }

    /// Returns true if `path` matches ANY attached directory of ANY workspace on `host`.
    pub fn contains_path(&self, host: &str, path: &str) -> bool {
        let key = ssh::normalize_project_path_key(path);
        if key.is_empty() {
            return false;
        }
        self.hosts.get(host).is_some_and(|list| {
            list.iter().any(|ws| {
                ws.paths
                    .iter()
                    .any(|p| ssh::normalize_project_path_key(p) == key)
            })
        })
    }

    /// Creates a new workspace (1 or more directories) on `host`.
    /// For single-directory creation when an identical single-dir workspace already exists,
    /// updates its name if explicitly provided and returns the existing workspace instead of duplicating.
    pub fn create_workspace(
        &mut self,
        host: &str,
        paths: Vec<String>,
        name: Option<String>,
        primary_path: Option<String>,
    ) -> Result<Workspace> {
        let host = host.trim();
        ensure!(!host.is_empty(), "Host cannot be empty.");
        let mut ws = Workspace::normalize(Some(Uuid::new_v4().to_string()), name.clone(), primary_path, paths)
            .context("Workspace must contain at least one valid directory.")?;

        let list = self.hosts.entry(host.to_owned()).or_default();
        if ws.paths.len() == 1 {
            let single_key = ssh::normalize_project_path_key(&ws.primary_path);
            if let Some(existing) = list.iter_mut().find(|item| {
                item.paths.len() == 1
                    && ssh::normalize_project_path_key(&item.primary_path) == single_key
            }) {
                if let Some(custom) = name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    existing.name = custom.to_owned();
                }
                return Ok(existing.clone());
            }
            // Keep deterministic ID only for legacy migration; explicit creation gets a unique UUID.
            ws.id = Uuid::new_v4().to_string();
        }
        list.push(ws.clone());
        Ok(ws)
    }

    pub fn rename_workspace(
        &mut self,
        host: &str,
        workspace_id: &str,
        name: &str,
    ) -> Result<Workspace> {
        let list = self
            .hosts
            .get_mut(host)
            .context("Workspace not found for host.")?;
        let ws = list
            .iter_mut()
            .find(|item| item.id == workspace_id)
            .context("Workspace not found.")?;
        let trimmed = name.trim();
        ws.name = if trimmed.is_empty() {
            path_basename(&ws.primary_path)
        } else {
            trimmed.to_owned()
        };
        Ok(ws.clone())
    }

    pub fn add_dir(&mut self, host: &str, workspace_id: &str, path: &str) -> Result<Workspace> {
        let key = ssh::normalize_project_path_key(path);
        ensure!(!key.is_empty(), "Directory path cannot be empty.");
        let cleaned = ssh::clean_project_path_for_storage(path);
        let list = self
            .hosts
            .get_mut(host)
            .context("Workspace not found for host.")?;
        let ws = list
            .iter_mut()
            .find(|item| item.id == workspace_id)
            .context("Workspace not found.")?;
        if !ws
            .paths
            .iter()
            .any(|existing| ssh::normalize_project_path_key(existing) == key)
        {
            ws.paths.push(cleaned);
        }
        Ok(ws.clone())
    }

    /// Removes a directory from a workspace.
    /// Never leaves 0 directories; if the primary directory is removed, promotes the next directory.
    pub fn remove_dir(
        &mut self,
        host: &str,
        workspace_id: &str,
        path: &str,
    ) -> Result<Workspace> {
        let key = ssh::normalize_project_path_key(path);
        ensure!(!key.is_empty(), "Directory path cannot be empty.");
        let list = self
            .hosts
            .get_mut(host)
            .context("Workspace not found for host.")?;
        let ws = list
            .iter_mut()
            .find(|item| item.id == workspace_id)
            .context("Workspace not found.")?;
        let pos = ws
            .paths
            .iter()
            .position(|existing| ssh::normalize_project_path_key(existing) == key)
            .context("Directory is not part of this workspace.")?;
        if ws.paths.len() <= 1 {
            bail!("工作区至少需要保留一个目录，如需移除请删除整个工作区。");
        }
        let removing_primary =
            ssh::normalize_project_path_key(&ws.primary_path) == key || pos == 0;
        let old_primary_base = path_basename(&ws.primary_path);
        ws.paths.remove(pos);
        if removing_primary {
            ws.primary_path = ws.paths[0].clone();
            if ws.name.trim().is_empty() || ws.name == old_primary_base {
                ws.name = path_basename(&ws.primary_path);
            }
        }
        Ok(ws.clone())
    }

    pub fn set_primary_dir(
        &mut self,
        host: &str,
        workspace_id: &str,
        path: &str,
    ) -> Result<Workspace> {
        let key = ssh::normalize_project_path_key(path);
        ensure!(!key.is_empty(), "Directory path cannot be empty.");
        let list = self
            .hosts
            .get_mut(host)
            .context("Workspace not found for host.")?;
        let ws = list
            .iter_mut()
            .find(|item| item.id == workspace_id)
            .context("Workspace not found.")?;
        let pos = ws
            .paths
            .iter()
            .position(|existing| ssh::normalize_project_path_key(existing) == key)
            .context("Directory is not part of this workspace.")?;
        if pos > 0 {
            let chosen = ws.paths.remove(pos);
            ws.paths.insert(0, chosen);
        }
        ws.primary_path = ws.paths[0].clone();
        Ok(ws.clone())
    }

    pub fn delete_workspace(&mut self, host: &str, workspace_id: &str) -> Result<Workspace> {
        let list = self
            .hosts
            .get_mut(host)
            .context("Workspace not found for host.")?;
        let pos = list
            .iter()
            .position(|item| item.id == workspace_id)
            .context("Workspace not found.")?;
        let removed = list.remove(pos);
        if list.is_empty() {
            self.hosts.remove(host);
        }
        Ok(removed)
    }

    /// Legacy `add_project` / `unhide_project` behavior: ensures a 1-directory workspace exists for `path`.
    /// Returns `true` if a new workspace was added.
    pub fn ensure_single_project(&mut self, host: &str, path: &str) -> bool {
        let key = ssh::normalize_project_path_key(path);
        if host.trim().is_empty() || key.is_empty() {
            return false;
        }
        let cleaned = ssh::clean_project_path_for_storage(path);
        if cleaned.is_empty() {
            return false;
        }
        let list = self.hosts.entry(host.trim().to_owned()).or_default();
        if list.iter().any(|ws| {
            ws.paths.len() == 1 && ssh::normalize_project_path_key(&ws.primary_path) == key
        }) {
            return false;
        }
        if let Some(ws) = Workspace::from_legacy_path(cleaned) {
            list.push(ws);
            return true;
        }
        false
    }

    /// Legacy `hide_project` behavior: removes matching single-directory workspace (or workspace
    /// whose primary path matches `path`). Returns `true` if modified.
    pub fn hide_project_path(&mut self, host: &str, path: &str) -> bool {
        let key = ssh::normalize_project_path_key(path);
        if key.is_empty() {
            return false;
        }
        let mut changed = false;
        let remove_host = if let Some(list) = self.hosts.get_mut(host) {
            let before = list.len();
            // Prefer removing exact single-dir workspace first; if none, remove workspace whose primary matches.
            let has_single = list.iter().any(|ws| ws.is_single_path(path));
            if has_single {
                list.retain(|ws| !ws.is_single_path(path));
            } else {
                list.retain(|ws| ssh::normalize_project_path_key(&ws.primary_path) != key);
            }
            changed = list.len() != before;
            list.is_empty()
        } else {
            false
        };
        if remove_host {
            self.hosts.remove(host);
        }
        changed
    }

    /// Auto-syncs discovered LS projects and multi-directory conversations without duplicating
    /// directories already attached to an existing workspace or hidden by user settings.
    pub fn sync_discovered(
        &mut self,
        host: &str,
        discovered_single_paths: &[String],
        conversation_path_groups: &[Vec<String>],
        settings: &AppSettings,
    ) -> bool {
        let host = host.trim();
        if host.is_empty() {
            return false;
        }
        let mut changed = false;

        // 1. Multi-directory conversations: if all visible dirs are not already covered by an
        // existing workspace, register a multi-directory workspace so the conversation groups cleanly.
        for group in conversation_path_groups {
            let visible_paths: Vec<String> = group
                .iter()
                .filter(|p| !settings.is_project_hidden(host, p))
                .cloned()
                .collect();
            let Some(candidate) = Workspace::normalize(None, None, None, visible_paths) else {
                continue;
            };
            if candidate.paths.len() < 2 {
                continue;
            }
            let cand_keys: HashSet<String> = candidate.path_keys().into_iter().collect();
            let already_covered = self.hosts.get(host).is_some_and(|list| {
                list.iter().any(|ws| {
                    let ws_keys: HashSet<String> = ws.path_keys().into_iter().collect();
                    cand_keys.is_subset(&ws_keys)
                })
            });
            if !already_covered {
                let list = self.hosts.entry(host.to_owned()).or_default();
                list.push(candidate);
                changed = true;
            }
        }

        // 2. Single discovered paths: skip anything hidden or already contained in ANY workspace.
        let mut existing_keys: HashSet<String> = self
            .hosts
            .get(host)
            .into_iter()
            .flatten()
            .flat_map(|ws| ws.path_keys())
            .collect();

        for path in discovered_single_paths {
            if settings.is_project_hidden(host, path) {
                continue;
            }
            let key = ssh::normalize_project_path_key(path);
            if key.is_empty() || !existing_keys.insert(key) {
                continue;
            }
            if let Some(ws) = Workspace::from_legacy_path(path.clone()) {
                self.hosts.entry(host.to_owned()).or_default().push(ws);
                changed = true;
            }
        }

        changed
    }

    pub fn rename_host(&mut self, old_alias: &str, new_alias: &str) -> bool {
        let Some(old_list) = self.hosts.remove(old_alias) else {
            return false;
        };
        let entry = self.hosts.entry(new_alias.to_owned()).or_default();
        entry.extend(old_list);
        *entry = normalize_host_workspaces(std::mem::take(entry));
        true
    }

    pub fn remove_host(&mut self, alias: &str) -> bool {
        self.hosts.remove(alias).is_some()
    }

    pub fn filter_visible(&self, settings: &AppSettings) -> HostWorkspacesMap {
        let mut out = HostWorkspacesMap::new();
        for (host, list) in &self.hosts {
            let visible: Vec<Workspace> = list
                .iter()
                .filter(|ws| {
                    // Hide a workspace if every path in it is hidden (for single-dir projects, exact match).
                    !ws.paths.iter().all(|p| settings.is_project_hidden(host, p))
                })
                .cloned()
                .collect();
            if !visible.is_empty() {
                out.insert(host.clone(), visible);
            }
        }
        out
    }

    pub fn visible_for_host(&self, host: &str, settings: &AppSettings) -> Vec<Workspace> {
        self.hosts
            .get(host)
            .into_iter()
            .flatten()
            .filter(|ws| !ws.paths.iter().all(|p| settings.is_project_hidden(host, p)))
            .cloned()
            .collect()
    }

    /// Derives the legacy `BTreeMap<host, Vec<path>>` view (primary paths first, deduplicated).
    pub fn legacy_visible_projects_map(&self, settings: &AppSettings) -> LegacyProjects {
        let mut out = LegacyProjects::new();
        for (host, list) in self.filter_visible(settings) {
            let paths = collect_unique_paths(&list);
            if !paths.is_empty() {
                out.insert(host, paths);
            }
        }
        out
    }

    pub fn legacy_visible_host_projects(&self, host: &str, settings: &AppSettings) -> Vec<String> {
        collect_unique_paths(&self.visible_for_host(host, settings))
    }

    /// Resolves the ordered list of workspace directory paths (with `primary_path` first)
    /// for starting or updating a conversation on `host`.
    pub fn resolve_workspace_paths(
        &self,
        host: &str,
        workspace_id: Option<&str>,
        project: &str,
        explicit_paths: Option<&[String]>,
    ) -> Result<Vec<String>> {
        if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            let ws = self
                .find_workspace(host, ws_id)
                .context("This workspace is not configured for the selected host.")?;
            return Ok(ws.paths.clone());
        }

        if let Some(paths) = explicit_paths
            && !paths.is_empty()
        {
            let mut normalized = Vec::new();
            let mut seen = HashSet::new();
            let primary_clean = ssh::clean_project_path_for_storage(project);
            if !primary_clean.is_empty() {
                let key = ssh::normalize_project_path_key(&primary_clean);
                ensure!(
                    self.contains_path(host, &primary_clean),
                    "This project is not configured for the selected host."
                );
                seen.insert(key);
                normalized.push(primary_clean);
            }
            for p in paths {
                let key = ssh::normalize_project_path_key(p);
                if key.is_empty() || !seen.insert(key) {
                    continue;
                }
                ensure!(
                    self.contains_path(host, p),
                    "Workspace directory `{p}` is not configured for the selected host."
                );
                normalized.push(ssh::clean_project_path_for_storage(p));
            }
            if !normalized.is_empty() {
                return Ok(normalized);
            }
        }

        let project_trimmed = project.trim();
        ensure!(
            !project_trimmed.is_empty(),
            "This project is not configured for the selected host."
        );
        let key = ssh::normalize_project_path_key(project_trimmed);
        let list = self
            .hosts
            .get(host)
            .context("This project is not configured for the selected host.")?;

        // Prefer a workspace whose primary_path matches `project` (preferring single-dir exact match if ambiguous,
        // otherwise the matching multi-dir workspace).
        if let Some(ws) = list
            .iter()
            .find(|ws| ws.paths.len() == 1 && ssh::normalize_project_path_key(&ws.primary_path) == key)
            .or_else(|| {
                list.iter()
                    .find(|ws| ssh::normalize_project_path_key(&ws.primary_path) == key)
            })
            .or_else(|| list.iter().find(|ws| ws.contains_path(project_trimmed)))
        {
            return Ok(ws.paths.clone());
        }

        bail!("This project is not configured for the selected host.")
    }
}

fn collect_unique_paths(workspaces: &[Workspace]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    // Primary paths first, then any additional attached paths.
    for ws in workspaces {
        let key = ssh::normalize_project_path_key(&ws.primary_path);
        if !key.is_empty() && seen.insert(key) {
            out.push(ws.primary_path.clone());
        }
    }
    for ws in workspaces {
        for p in &ws.paths {
            let key = ssh::normalize_project_path_key(p);
            if !key.is_empty() && seen.insert(key) {
                out.push(p.clone());
            }
        }
    }
    out
}

fn normalize_host_workspaces(items: Vec<Workspace>) -> Vec<Workspace> {
    let mut out: Vec<Workspace> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_single_keys: HashSet<String> = HashSet::new();

    for raw in items {
        let Some(ws) = Workspace::normalize(
            Some(raw.id),
            Some(raw.name),
            Some(raw.primary_path),
            raw.paths,
        ) else {
            continue;
        };
        if !seen_ids.insert(ws.id.clone()) {
            continue;
        }
        if ws.paths.len() == 1 {
            let single_key = ssh::normalize_project_path_key(&ws.primary_path);
            if !seen_single_keys.insert(single_key) {
                continue;
            }
        }
        out.push(ws);
    }
    out
}

/// Matches a conversation (identified by its `workspace_paths`) to at most ONE workspace in `workspaces`.
///
/// Ranking rules (highest priority first):
/// 1. Covers ALL directories of the conversation (`overlap == conv_keys.len()`).
/// 2. Higher count of overlapping directories (`overlap`).
/// 3. Exact directory-set match (`covers_all && ws.paths.len() == conv_keys.len()`).
/// 4. Multi-directory workspace preferred when the conversation spans multiple directories.
/// 5. Workspace `primary_path` matches the conversation's first (primary) directory.
/// 6. Tighter fit (fewer unmatched extra directories in the workspace).
/// 7. Earlier workspace in `workspaces` (deterministic tie-breaker).
pub fn match_conversation_workspace<'a>(
    workspaces: &'a [Workspace],
    conv_paths: &[String],
) -> Option<&'a Workspace> {
    let mut conv_keys: Vec<String> = Vec::new();
    let mut conv_set: HashSet<String> = HashSet::new();
    for path in conv_paths {
        let key = ssh::normalize_project_path_key(path);
        if !key.is_empty() && conv_set.insert(key.clone()) {
            conv_keys.push(key);
        }
    }
    if conv_keys.is_empty() {
        return None;
    }

    let conv_primary = &conv_keys[0];
    let conv_is_multi = conv_keys.len() > 1;

    workspaces
        .iter()
        .enumerate()
        .filter_map(|(idx, ws)| {
            let ws_keys: HashSet<String> = ws.path_keys().into_iter().collect();
            let overlap = conv_keys.iter().filter(|k| ws_keys.contains(*k)).count();
            if overlap == 0 {
                return None;
            }
            let covers_all = overlap == conv_keys.len();
            let exact_set = covers_all && ws_keys.len() == conv_keys.len();
            let multi_for_multi = conv_is_multi && ws_keys.len() > 1;
            let primary_match = ssh::normalize_project_path_key(&ws.primary_path) == *conv_primary;
            let extra_dirs = ws_keys.len().saturating_sub(overlap);

            let rank = (
                covers_all,
                overlap,
                exact_set,
                multi_for_multi,
                primary_match,
                Reverse(extra_dirs),
                Reverse(idx),
            );
            Some((rank, ws))
        })
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, ws)| ws)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_legacy_projects_json_to_single_dir_workspaces() {
        let legacy = br#"{
            "local": ["/home/dev/web/", "/home/dev/web", "/home/dev/api"],
            "win": ["D:\\Code\\App\\"]
        }"#;
        let store = WorkspaceStore::from_json_bytes(legacy).expect("legacy json should load");
        let local = store.list_host("local");
        assert_eq!(local.len(), 2);
        assert_eq!(local[0].primary_path, "/home/dev/web");
        assert_eq!(local[0].paths, vec!["/home/dev/web"]);
        assert_eq!(local[0].name, "web");
        assert_eq!(local[0].id, legacy_workspace_id("/home/dev/web"));

        assert_eq!(local[1].primary_path, "/home/dev/api");
        assert_eq!(local[1].name, "api");

        let win = store.list_host("win");
        assert_eq!(win.len(), 1);
        assert_eq!(win[0].primary_path, r"D:\Code\App");
        assert_eq!(win[0].name, "App");

        // Round-trip serialization preserves modern workspace structure cleanly.
        let encoded = store.to_json_pretty().unwrap();
        let reloaded = WorkspaceStore::from_json_bytes(&encoded).unwrap();
        assert_eq!(reloaded, store);
    }

    #[test]
    fn loads_mixed_legacy_and_multi_dir_workspace_entries() {
        let mixed = br#"{
            "local": [
                "/home/dev/standalone",
                {
                    "id": "ws-full",
                    "name": "Fullstack",
                    "primaryPath": "/home/dev/api",
                    "paths": ["/home/dev/web", "/home/dev/api/", "/home/dev/web/"]
                }
            ]
        }"#;
        let store = WorkspaceStore::from_json_bytes(mixed).unwrap();
        let list = store.list_host("local");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].paths, vec!["/home/dev/standalone"]);
        assert_eq!(list[1].id, "ws-full");
        assert_eq!(list[1].name, "Fullstack");
        // primaryPath is always promoted to index 0 and paths are deduplicated.
        assert_eq!(list[1].primary_path, "/home/dev/api");
        assert_eq!(list[1].paths, vec!["/home/dev/api", "/home/dev/web"]);
    }

    #[test]
    fn crud_add_remove_primary_promotion_and_non_empty_guard() {
        let mut store = WorkspaceStore::default();
        let ws = store
            .create_workspace(
                "local",
                vec!["/code/frontend/".into(), "/code/backend".into()],
                None,
                None,
            )
            .unwrap();
        assert_eq!(ws.name, "frontend");
        assert_eq!(ws.primary_path, "/code/frontend");
        assert_eq!(ws.paths, vec!["/code/frontend", "/code/backend"]);

        // Add directory (and ignore duplicate)
        let ws = store.add_dir("local", &ws.id, "/code/shared/").unwrap();
        let ws = store.add_dir("local", &ws.id, "/code/shared").unwrap();
        assert_eq!(
            ws.paths,
            vec!["/code/frontend", "/code/backend", "/code/shared"]
        );

        // Set primary directory moves it to index 0
        let ws = store
            .set_primary_dir("local", &ws.id, "/code/backend")
            .unwrap();
        assert_eq!(ws.primary_path, "/code/backend");
        assert_eq!(
            ws.paths,
            vec!["/code/backend", "/code/frontend", "/code/shared"]
        );

        // Rename workspace
        let ws = store
            .rename_workspace("local", &ws.id, "Platform Monospace")
            .unwrap();
        assert_eq!(ws.name, "Platform Monospace");

        // Removing primary promotes next directory while preserving custom name
        let ws = store
            .remove_dir("local", &ws.id, "/code/backend")
            .unwrap();
        assert_eq!(ws.primary_path, "/code/frontend");
        assert_eq!(ws.paths, vec!["/code/frontend", "/code/shared"]);
        assert_eq!(ws.name, "Platform Monospace");

        // Remove second dir leaves 1 dir
        let ws = store.remove_dir("local", &ws.id, "/code/shared").unwrap();
        assert_eq!(ws.paths, vec!["/code/frontend"]);

        // Never allow removing the last remaining directory
        assert!(store.remove_dir("local", &ws.id, "/code/frontend").is_err());

        // Delete workspace cleans up host map
        let removed = store.delete_workspace("local", &ws.id).unwrap();
        assert_eq!(removed.id, ws.id);
        assert!(store.list_host("local").is_empty());
    }

    #[test]
    fn conversation_matching_prioritizes_multi_dir_and_avoids_duplication() {
        let single_web = Workspace::normalize(
            Some("ws-web".into()),
            Some("web".into()),
            Some("/code/web".into()),
            vec!["/code/web".into()],
        )
        .unwrap();
        let single_api = Workspace::normalize(
            Some("ws-api".into()),
            Some("api".into()),
            Some("/code/api".into()),
            vec!["/code/api".into()],
        )
        .unwrap();
        let multi = Workspace::normalize(
            Some("ws-full".into()),
            Some("Fullstack".into()),
            Some("/code/web".into()),
            vec!["/code/web".into(), "/code/api".into()],
        )
        .unwrap();
        let superset = Workspace::normalize(
            Some("ws-all".into()),
            Some("All".into()),
            Some("/code/web".into()),
            vec![
                "/code/web".into(),
                "/code/api".into(),
                "/code/docs".into(),
            ],
        )
        .unwrap();

        let workspaces = vec![
            single_web.clone(),
            single_api.clone(),
            multi.clone(),
            superset.clone(),
        ];

        // Multi-dir conversation matches exact multi-dir workspace over singles and superset
        let matched = match_conversation_workspace(
            &workspaces,
            &["/code/web".into(), "/code/api".into()],
        );
        assert_eq!(matched.map(|w| w.id.as_str()), Some("ws-full"));

        // Multi-dir conversation spanning all 3 dirs matches superset
        let matched = match_conversation_workspace(
            &workspaces,
            &[
                "/code/web".into(),
                "/code/api".into(),
                "/code/docs".into(),
            ],
        );
        assert_eq!(matched.map(|w| w.id.as_str()), Some("ws-all"));

        // Standalone single-dir conversation falls back cleanly to standalone single-dir project
        let matched = match_conversation_workspace(&workspaces, &["/code/api".into()]);
        assert_eq!(matched.map(|w| w.id.as_str()), Some("ws-api"));

        // When no standalone exists for an attached dir, matches the multi-dir workspace containing it
        let only_multi = vec![multi.clone()];
        let matched = match_conversation_workspace(&only_multi, &["/code/api".into()]);
        assert_eq!(matched.map(|w| w.id.as_str()), Some("ws-full"));

        // Unrelated conversation returns None
        let matched = match_conversation_workspace(&workspaces, &["/code/other".into()]);
        assert!(matched.is_none());
    }

    #[test]
    fn sync_discovered_does_not_duplicate_attached_workspace_dirs() {
        let mut store = WorkspaceStore::default();
        store
            .create_workspace(
                "local",
                vec!["/code/web".into(), "/code/api".into()],
                Some("Fullstack".into()),
                None,
            )
            .unwrap();
        let settings = AppSettings::default();
        let changed = store.sync_discovered(
            "local",
            &["/code/web".into(), "/code/api".into(), "/code/new".into()],
            &[vec!["/code/web".into(), "/code/api".into()]],
            &settings,
        );
        assert!(changed);
        let list = store.list_host("local");
        // Fullstack + /code/new ONLY — /code/api was NOT duplicated as standalone!
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "Fullstack");
        assert_eq!(list[1].primary_path, "/code/new");
    }

    #[test]
    fn build_root_labels_disambiguates_duplicate_basenames() {
        let labels = build_root_labels(&[
            "/code/services/api".into(),
            "/code/clients/api".into(),
            "/code/docs".into(),
        ]);
        assert_eq!(labels, vec!["services/api", "clients/api", "docs"]);
    }
}
