function toProjectRelativePath(project: string, rawPath: string): string | null {
  let clean = rawPath;
  if (!clean) return null;

  if (/^file:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      clean = decodeURIComponent(parsed.pathname);
      if (/^\/[a-zA-Z]:\//.test(clean)) clean = clean.slice(1);
    } catch {
      return null;
    }
  }

  clean = clean.replace(/\\/g, "/");
  const normProject = project.replace(/\\/g, "/").replace(/\/+$/, "");

  const isAbsolute = clean.startsWith("/") || /^[a-zA-Z]:\//.test(clean);
  let relative = clean;

  if (isAbsolute) {
    if (!normProject) return null;
    const winStyle = /^[a-zA-Z]:\//.test(normProject) || /^[a-zA-Z]:\//.test(clean);
    const comparePath = winStyle ? clean.toLowerCase() : clean;
    const compareRoot = winStyle ? normProject.toLowerCase() : normProject;
    if (comparePath === compareRoot) return null;
    if (comparePath.startsWith(compareRoot + "/")) {
      relative = clean.slice(normProject.length + 1);
    } else {
      return null;
    }
  }

  relative = relative.replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!relative) return null;
  const parts = relative.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return parts.join("/");
}

export type WorkspaceRecord = {
  id: string;
  name: string;
  primaryPath: string;
  paths: string[];
};

export type WorkspaceRootEntry = {
  path: string;
  label: string;
  isPrimary: boolean;
  index: number;
};

export type MultiRootFileCandidate = {
  path: string;
  directory: boolean;
  rootPath?: string;
  rootLabel?: string;
  relativePath?: string;
};

function stripWindowsExtendedPrefix(raw: string): string {
  if (/^(?:\\\\\?\\unc\\|\/\/\?\/unc\/)/i.test(raw)) {
    return `\\\\${raw.slice(8)}`;
  }
  if (/^(?:\\\\\?\\|\/\/\?\/)[a-zA-Z]:/.test(raw)) {
    return raw.slice(4);
  }
  return raw;
}

function isWindowsDrivePath(raw: string): boolean {
  return /^[a-zA-Z]:/.test(raw);
}

function isUncPath(raw: string): boolean {
  return /^\\\\[^\\/]/.test(raw) || /^\/\/[^\\/]/.test(raw);
}

function collapseSlashes(raw: string): string {
  return raw.replace(/\/+/g, "/");
}

/**
 * Normalizes a directory path into a canonical comparison key matching Rust `normalize_project_path_key`.
 */
export function normalizeWorkspacePathKey(rawPath: string): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  const raw = stripWindowsExtendedPrefix(trimmed);

  if (isWindowsDrivePath(raw)) {
    let normalized = collapseSlashes(raw.replace(/\\/g, "/"));
    if (normalized.length === 2) {
      normalized += "/";
    } else {
      while (normalized.length > 3 && normalized.endsWith("/")) {
        normalized = normalized.slice(0, -1);
      }
    }
    return normalized.toLowerCase();
  }

  if (isUncPath(raw)) {
    const rest = collapseSlashes(raw.replace(/^[\\/]+/, "").replace(/\\/g, "/")).replace(/\/+$/, "");
    return rest ? `//${rest.toLowerCase()}` : "//";
  }

  if (!raw.startsWith("/") && raw.includes("\\")) {
    let normalized = collapseSlashes(raw.replace(/\\/g, "/"));
    while (normalized.length > 1 && normalized.endsWith("/")) {
      normalized = normalized.slice(0, -1);
    }
    return normalized.toLowerCase();
  }

  let normalized = collapseSlashes(raw);
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function cleanWorkspacePath(rawPath: string): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  const raw = stripWindowsExtendedPrefix(trimmed);

  if (isWindowsDrivePath(raw)) {
    let cleaned = raw;
    while (cleaned.length > 3 && (cleaned.endsWith("\\") || cleaned.endsWith("/"))) {
      cleaned = cleaned.slice(0, -1);
    }
    return cleaned;
  }

  if (isUncPath(raw)) {
    let cleaned = raw;
    while (cleaned.length > 2 && (cleaned.endsWith("\\") || cleaned.endsWith("/"))) {
      cleaned = cleaned.slice(0, -1);
    }
    return cleaned;
  }

  let cleaned = raw;
  while (cleaned.length > 1 && cleaned.endsWith("/")) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

export function workspacePathBasename(rawPath: string): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  const cleaned = trimmed.replace(/[\\/]+$/, "");
  if (!cleaned) return "/";
  if (/^[a-zA-Z]:$/.test(cleaned)) return `${cleaned}/`;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : cleaned;
}

export function legacyWorkspaceId(path: string): string {
  const key = normalizeWorkspacePathKey(path);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(key)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return `ws-legacy-${hash.toString(16).padStart(16, "0")}`;
}

export function normalizeWorkspace(
  raw: {
    id?: string | null;
    name?: string | null;
    primaryPath?: string | null;
    paths?: readonly string[] | null;
  },
): WorkspaceRecord | null {
  const deduped: string[] = [];
  const seenKeys: string[] = [];

  for (const entry of raw.paths ?? []) {
    const key = normalizeWorkspacePathKey(entry);
    if (!key || seenKeys.includes(key)) continue;
    const cleaned = cleanWorkspacePath(entry);
    if (!cleaned) continue;
    seenKeys.push(key);
    deduped.push(cleaned);
  }

  if (raw.primaryPath) {
    const primaryKey = normalizeWorkspacePathKey(raw.primaryPath);
    if (primaryKey) {
      const idx = seenKeys.indexOf(primaryKey);
      if (idx > 0) {
        const [chosen] = deduped.splice(idx, 1);
        const [chosenKey] = seenKeys.splice(idx, 1);
        deduped.unshift(chosen);
        seenKeys.unshift(chosenKey);
      } else if (idx === -1) {
        const cleaned = cleanWorkspacePath(raw.primaryPath);
        if (cleaned) {
          deduped.unshift(cleaned);
          seenKeys.unshift(primaryKey);
        }
      }
    }
  }

  if (deduped.length === 0) return null;

  const primaryPath = deduped[0];
  const name = raw.name?.trim() || workspacePathBasename(primaryPath);
  const id = raw.id?.trim() || legacyWorkspaceId(primaryPath);
  return { id, name, primaryPath, paths: deduped };
}

export function workspacesFromLegacyProjects(paths: readonly string[]): WorkspaceRecord[] {
  const out: WorkspaceRecord[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    const key = normalizeWorkspacePathKey(p);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const ws = normalizeWorkspace({ paths: [p], primaryPath: p });
    if (ws) out.push(ws);
  }
  return out;
}

export function setWorkspacePrimaryLocal(ws: WorkspaceRecord, nextPrimary: string): WorkspaceRecord {
  const targetKey = normalizeWorkspacePathKey(nextPrimary);
  const idx = ws.paths.findIndex((p) => normalizeWorkspacePathKey(p) === targetKey);
  if (idx < 0) {
    throw new Error("Directory is not part of this workspace.");
  }
  if (idx === 0) {
    return { ...ws, primaryPath: ws.paths[0], paths: [...ws.paths] };
  }
  const nextPaths = [...ws.paths];
  const [chosen] = nextPaths.splice(idx, 1);
  nextPaths.unshift(chosen);
  return { ...ws, primaryPath: chosen, paths: nextPaths };
}

export function removeWorkspaceDirLocal(ws: WorkspaceRecord, pathToRemove: string): WorkspaceRecord {
  const targetKey = normalizeWorkspacePathKey(pathToRemove);
  const idx = ws.paths.findIndex((p) => normalizeWorkspacePathKey(p) === targetKey);
  if (idx < 0) {
    throw new Error("Directory is not part of this workspace.");
  }
  if (ws.paths.length <= 1) {
    throw new Error("Workspace must retain at least one directory.");
  }
  const removingPrimary = normalizeWorkspacePathKey(ws.primaryPath) === targetKey || idx === 0;
  const oldPrimaryBase = workspacePathBasename(ws.primaryPath);
  const nextPaths = ws.paths.filter((_, i) => i !== idx);
  const nextPrimary = removingPrimary ? nextPaths[0] : ws.primaryPath;
  const nextName =
    removingPrimary && (!ws.name.trim() || ws.name === oldPrimaryBase)
      ? workspacePathBasename(nextPrimary)
      : ws.name;
  return {
    ...ws,
    name: nextName,
    primaryPath: nextPrimary,
    paths: nextPaths,
  };
}

/**
 * Builds concise, unambiguous display labels for an ordered list of root paths.
 */
export function buildWorkspaceRootLabels(paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  const splitSegments = paths.map((p) => {
    const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!norm) return ["/"];
    return norm.split("/").filter(Boolean);
  });

  const depths = paths.map(() => 1);
  const labels = splitSegments.map((segs, idx) => segs.slice(Math.max(0, segs.length - depths[idx])).join("/"));

  for (let round = 0; round < 8; round++) {
    const buckets = new Map<string, number[]>();
    labels.forEach((label, idx) => {
      const key = label.toLowerCase();
      const list = buckets.get(key);
      if (list) list.push(idx);
      else buckets.set(key, [idx]);
    });
    let progressed = false;
    for (const indices of buckets.values()) {
      if (indices.length <= 1) continue;
      for (const idx of indices) {
        if (depths[idx] < splitSegments[idx].length) {
          depths[idx]++;
          const segs = splitSegments[idx];
          labels[idx] = segs.slice(Math.max(0, segs.length - depths[idx])).join("/");
          progressed = true;
        }
      }
    }
    if (!progressed) break;
  }

  const seen = new Map<string, number>();
  return labels.map((label) => {
    const key = label.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count > 1 ? `${label} (${count})` : label;
  });
}

export function buildWorkspaceRootEntries(paths: readonly string[]): WorkspaceRootEntry[] {
  const labels = buildWorkspaceRootLabels(paths);
  return paths.map((path, index) => ({
    path,
    label: labels[index] ?? workspacePathBasename(path),
    isPrimary: index === 0,
    index,
  }));
}

/**
 * Matches a conversation's workspace paths to at most ONE workspace (avoiding duplication).
 * Prioritizes workspaces covering ALL matched directories (and multi-dir workspaces for multi-dir
 * conversations), falling back cleanly to standalone single-dir projects.
 */
export function matchConversationWorkspace<T extends WorkspaceRecord>(
  workspaces: readonly T[],
  convPaths: readonly string[],
): T | undefined {
  const convKeys: string[] = [];
  const convSet = new Set<string>();
  for (const path of convPaths) {
    const key = normalizeWorkspacePathKey(path);
    if (key && !convSet.has(key)) {
      convSet.add(key);
      convKeys.push(key);
    }
  }
  if (convKeys.length === 0) return undefined;

  const convPrimary = convKeys[0];
  const convIsMulti = convKeys.length > 1;

  let bestWs: T | undefined;
  let bestScore: [number, number, number, number, number, number, number] | undefined;

  for (let idx = 0; idx < workspaces.length; idx++) {
    const ws = workspaces[idx];
    const wsKeys = new Set(ws.paths.map(normalizeWorkspacePathKey).filter(Boolean));
    let overlap = 0;
    for (const k of convKeys) {
      if (wsKeys.has(k)) overlap++;
    }
    if (overlap === 0) continue;

    const coversAll = overlap === convKeys.length ? 1 : 0;
    const exactSet = coversAll && wsKeys.size === convKeys.length ? 1 : 0;
    const multiForMulti = convIsMulti && wsKeys.size > 1 ? 1 : 0;
    const primaryMatch = normalizeWorkspacePathKey(ws.primaryPath) === convPrimary ? 1 : 0;
    const extraDirs = wsKeys.size - overlap;

    const score: [number, number, number, number, number, number, number] = [
      coversAll,
      overlap,
      exactSet,
      multiForMulti,
      primaryMatch,
      -extraDirs,
      -idx,
    ];

    if (!bestScore || compareScoreTuples(score, bestScore) > 0) {
      bestScore = score;
      bestWs = ws;
    }
  }

  return bestWs;
}

function compareScoreTuples(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function groupConversationsByWorkspace<
  W extends WorkspaceRecord,
  C extends { workspacePaths: readonly string[]; archived?: boolean },
>(
  workspaces: readonly W[],
  conversations: readonly C[],
): { byWorkspaceId: Map<string, C[]>; unmapped: C[] } {
  const byWorkspaceId = new Map<string, C[]>();
  for (const ws of workspaces) {
    byWorkspaceId.set(ws.id, []);
  }
  const unmapped: C[] = [];

  for (const conv of conversations) {
    if (conv.archived) continue;
    const matched = matchConversationWorkspace(workspaces, conv.workspacePaths);
    if (matched) {
      byWorkspaceId.get(matched.id)!.push(conv);
    } else {
      unmapped.push(conv);
    }
  }
  return { byWorkspaceId, unmapped };
}

/**
 * Resolves a file path (absolute, `file://`, `<rootLabel>/<relPath>`, or relative) against
 * an ordered list of workspace roots.
 */
export function resolveWorkspaceTargetPath(
  roots: readonly string[],
  rawPath: string,
  explicitRootPath?: string,
): { rootPath: string; relativePath: string; rootLabel: string } | null {
  if (!roots.length || !rawPath) return null;
  const entries = buildWorkspaceRootEntries(roots);

  // 1. Explicit root specified (e.g. from WorkspaceSearchPanel, GitPanel, QuickOpenModal).
  if (explicitRootPath) {
    const explicitKey = normalizeWorkspacePathKey(explicitRootPath);
    const entry = entries.find((e) => normalizeWorkspacePathKey(e.path) === explicitKey);
    if (entry) {
      const rel = toProjectRelativePath(entry.path, rawPath);
      if (rel) return { rootPath: entry.path, relativePath: rel, rootLabel: entry.label };
    }
  }

  // 2. Absolute path or file:// URI -> longest matching root prefix wins.
  const trimmed = rawPath.trim();
  const isAbsOrUri = /^file:\/\//i.test(trimmed) || trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (isAbsOrUri) {
    const sorted = [...entries].sort((a, b) => b.path.length - a.path.length);
    for (const entry of sorted) {
      const rel = toProjectRelativePath(entry.path, trimmed);
      if (rel) return { rootPath: entry.path, relativePath: rel, rootLabel: entry.label };
    }
    return null;
  }

  // 3. Multi-root `<rootLabel>/<relPath>` prefixed citation or candidate path.
  const norm = trimmed.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "");
  if (entries.length > 1) {
    const sortedByLabel = [...entries].sort((a, b) => b.label.length - a.label.length);
    for (const entry of sortedByLabel) {
      const prefix = `${entry.label}/`;
      if (norm.toLowerCase().startsWith(prefix.toLowerCase())) {
        const rest = norm.slice(prefix.length);
        const rel = toProjectRelativePath(entry.path, rest);
        if (rel) return { rootPath: entry.path, relativePath: rel, rootLabel: entry.label };
      }
    }
  }

  // 4. Relative path fallback to primary root.
  const primary = entries[0];
  const rel = toProjectRelativePath(primary.path, norm);
  if (!rel) return null;
  return { rootPath: primary.path, relativePath: rel, rootLabel: primary.label };
}

export function formatWorkspaceDisplayPath(
  roots: readonly string[],
  rawPath: string,
  explicitRootPath?: string,
): string {
  const resolved = resolveWorkspaceTargetPath(roots, rawPath, explicitRootPath);
  if (!resolved) return rawPath.replace(/\\/g, "/");
  return roots.length > 1
    ? `${resolved.rootLabel}/${resolved.relativePath}`
    : resolved.relativePath;
}

/**
 * Merges and ranks file candidates gathered across multiple workspace roots,
 * preserving unambiguous `<rootLabel>/<relativePath>` paths and root metadata.
 */
export function mergeMultiRootFileCandidates(
  rootResults: readonly {
    rootPath: string;
    rootLabel?: string;
    items: readonly { path: string; directory: boolean }[];
  }[],
  rawQuery: string,
  limit = 80,
): MultiRootFileCandidate[] {
  if (rootResults.length === 0) return [];
  if (rootResults.length === 1) {
    return rootResults[0].items.slice(0, limit).map((item) => ({
      path: item.path,
      directory: item.directory,
    }));
  }

  const computedLabels = buildWorkspaceRootLabels(rootResults.map((r) => r.rootPath));
  const labeled = rootResults.map((r, idx) => ({
    rootPath: r.rootPath,
    rootLabel: r.rootLabel?.trim() || computedLabels[idx],
    items: r.items,
  }));

  const query = rawQuery.trim().replace(/\\/g, "/");
  const queryLower = query.toLowerCase();

  if (!query) {
    const out: MultiRootFileCandidate[] = [];
    for (const root of labeled) {
      out.push({
        path: root.rootLabel,
        directory: true,
        rootPath: root.rootPath,
        rootLabel: root.rootLabel,
        relativePath: "",
      });
    }
    const perRoot = Math.max(8, Math.floor(Math.max(0, limit - out.length) / labeled.length));
    for (const root of labeled) {
      for (const item of root.items.slice(0, perRoot)) {
        out.push({
          path: `${root.rootLabel}/${item.path}`,
          directory: item.directory,
          rootPath: root.rootPath,
          rootLabel: root.rootLabel,
          relativePath: item.path,
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  // Check if query explicitly drills into a specific `<rootLabel>/...`.
  const prefixMatches: { score: number; rootIdx: number; item: MultiRootFileCandidate }[] = [];
  let matchedPrefix = false;
  for (let rootIdx = 0; rootIdx < labeled.length; rootIdx++) {
    const root = labeled[rootIdx];
    const prefix = `${root.rootLabel.toLowerCase()}/`;
    if (queryLower.startsWith(prefix)) {
      matchedPrefix = true;
      const subQuery = queryLower.slice(prefix.length);
      root.items.forEach((item, rank) => {
        if (subQuery && !item.path.toLowerCase().includes(subQuery)) return;
        prefixMatches.push({
          score: 1000 - rank,
          rootIdx,
          item: {
            path: `${root.rootLabel}/${item.path}`,
            directory: item.directory,
            rootPath: root.rootPath,
            rootLabel: root.rootLabel,
            relativePath: item.path,
          },
        });
      });
    }
  }
  if (matchedPrefix) {
    prefixMatches.sort((a, b) => b.score - a.score || a.rootIdx - b.rootIdx || a.item.path.localeCompare(b.item.path));
    return prefixMatches.slice(0, limit).map((e) => e.item);
  }

  // General cross-root merge & ranking
  const scored: { score: number; rootIdx: number; item: MultiRootFileCandidate }[] = [];
  for (let rootIdx = 0; rootIdx < labeled.length; rootIdx++) {
    const root = labeled[rootIdx];
    const labelLower = root.rootLabel.toLowerCase();
    if (labelLower === queryLower) {
      scored.push({
        score: 900,
        rootIdx,
        item: {
          path: root.rootLabel,
          directory: true,
          rootPath: root.rootPath,
          rootLabel: root.rootLabel,
          relativePath: "",
        },
      });
    } else if (labelLower.startsWith(queryLower)) {
      scored.push({
        score: 750,
        rootIdx,
        item: {
          path: root.rootLabel,
          directory: true,
          rootPath: root.rootPath,
          rootLabel: root.rootLabel,
          relativePath: "",
        },
      });
    }

    root.items.forEach((item, rank) => {
      const base = (item.path.split("/").at(-1) ?? item.path).toLowerCase();
      const fullLower = `${labelLower}/${item.path.toLowerCase()}`;
      let bonus = 0;
      if (base === queryLower) bonus = 800;
      else if (base.startsWith(queryLower)) bonus = 700;
      else if (base.includes(queryLower)) bonus = 600;
      else if (fullLower.includes(queryLower)) bonus = 450;
      else return;
      scored.push({
        score: bonus - rank * 2,
        rootIdx,
        item: {
          path: `${root.rootLabel}/${item.path}`,
          directory: item.directory,
          rootPath: root.rootPath,
          rootLabel: root.rootLabel,
          relativePath: item.path,
        },
      });
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.item.path.length - b.item.path.length ||
      a.rootIdx - b.rootIdx ||
      a.item.path.localeCompare(b.item.path),
  );
  return scored.slice(0, limit).map((e) => e.item);
}

export type ExistingProjectOption = {
  path: string;
  name: string;
  label: string;
  duplicateName: boolean;
};

export type FolderListState = {
  paths: string[];
  primaryPath: string;
};

export function hasWorkspacePath(paths: readonly string[], targetPath: string): boolean {
  const targetKey = normalizeWorkspacePathKey(targetPath);
  if (!targetKey) return false;
  return paths.some((item) => normalizeWorkspacePathKey(item) === targetKey);
}

/**
 * Extracts standalone single-directory projects for the "Add from existing projects" menu,
 * excluding multi-folder workspaces and the currently edited workspace.
 */
export function buildExistingProjectOptions(
  workspaces: readonly WorkspaceRecord[],
  excludeWorkspaceId?: string,
): ExistingProjectOption[] {
  const seenKeys = new Set<string>();
  const rawItems: { path: string; name: string }[] = [];

  for (const ws of workspaces) {
    if (excludeWorkspaceId && ws.id === excludeWorkspaceId) continue;
    if (ws.paths.length !== 1) continue;
    const rawPath = ws.paths[0] ?? ws.primaryPath;
    const key = normalizeWorkspacePathKey(rawPath);
    if (!key || seenKeys.has(key)) continue;
    const cleaned = cleanWorkspacePath(rawPath);
    if (!cleaned) continue;
    seenKeys.add(key);
    const name = ws.name.trim() || workspacePathBasename(cleaned);
    rawItems.push({ path: cleaned, name });
  }

  const nameCounts = new Map<string, number>();
  for (const item of rawItems) {
    const key = item.name.toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  return rawItems.map((item) => {
    const duplicateName = (nameCounts.get(item.name.toLowerCase()) ?? 0) > 1;
    return {
      path: item.path,
      name: item.name,
      label: duplicateName ? `${item.name} — ${item.path}` : item.name,
      duplicateName,
    };
  });
}

export function appendWorkspacePaths(
  currentPaths: readonly string[],
  incomingPaths: readonly string[],
): string[] {
  const next: string[] = [];
  const seenKeys = new Set<string>();

  for (const raw of currentPaths) {
    const key = normalizeWorkspacePathKey(raw);
    const cleaned = cleanWorkspacePath(raw);
    if (!key || !cleaned || seenKeys.has(key)) continue;
    seenKeys.add(key);
    next.push(cleaned);
  }

  for (const raw of incomingPaths) {
    const key = normalizeWorkspacePathKey(raw);
    const cleaned = cleanWorkspacePath(raw);
    if (!key || !cleaned || seenKeys.has(key)) continue;
    seenKeys.add(key);
    next.push(cleaned);
  }

  return next;
}

export function resolvePrimaryPath(paths: readonly string[], preferredPrimary?: string): string {
  if (paths.length === 0) return "";
  const preferredKey = normalizeWorkspacePathKey(preferredPrimary ?? "");
  if (preferredKey) {
    const found = paths.find((item) => normalizeWorkspacePathKey(item) === preferredKey);
    if (found) return found;
  }
  return paths[0];
}

export function removeWorkspacePathItem(
  currentPaths: readonly string[],
  primaryPath: string,
  targetPath: string,
): FolderListState {
  const targetKey = normalizeWorkspacePathKey(targetPath);
  if (!targetKey) {
    return {
      paths: [...currentPaths],
      primaryPath: resolvePrimaryPath(currentPaths, primaryPath),
    };
  }
  const nextPaths = currentPaths.filter((item) => normalizeWorkspacePathKey(item) !== targetKey);
  return {
    paths: nextPaths,
    primaryPath: resolvePrimaryPath(nextPaths, primaryPath),
  };
}

export function toggleWorkspacePath(
  currentPaths: readonly string[],
  primaryPath: string,
  targetPath: string,
): FolderListState & { added: boolean } {
  if (hasWorkspacePath(currentPaths, targetPath)) {
    const removed = removeWorkspacePathItem(currentPaths, primaryPath, targetPath);
    return { ...removed, added: false };
  }
  const nextPaths = appendWorkspacePaths(currentPaths, [targetPath]);
  return {
    paths: nextPaths,
    primaryPath: resolvePrimaryPath(nextPaths, primaryPath),
    added: true,
  };
}

export function suggestWorkspaceName(
  paths: readonly string[],
  primaryPath = "",
  emptyFallback = "我的工作区",
): string {
  const cleaned = appendWorkspacePaths([], paths);
  if (cleaned.length === 0) return emptyFallback;
  const resolvedPrimary = resolvePrimaryPath(cleaned, primaryPath);
  const ordered = [
    resolvedPrimary,
    ...cleaned.filter((item) => normalizeWorkspacePathKey(item) !== normalizeWorkspacePathKey(resolvedPrimary)),
  ];
  const names = ordered.slice(0, 3).map(workspacePathBasename).filter(Boolean);
  return names.length > 0 ? names.join(", ") : emptyFallback;
}

/**
 * Returns a deterministic signature of normalized conversation workspace paths that are
 * neither covered by any current workspace nor hidden in host settings (ignoring archived
 * conversations). Returns an empty string when all active conversation paths are covered.
 */
export function collectUncoveredConversationPathSignature(
  workspaces: readonly WorkspaceRecord[],
  conversations: readonly { workspacePaths: readonly string[]; archived?: boolean }[],
  hiddenPaths: readonly string[] = [],
): string {
  const coveredKeys = new Set<string>();
  for (const ws of workspaces) {
    for (const p of ws.paths) {
      const key = normalizeWorkspacePathKey(p);
      if (key) coveredKeys.add(key);
    }
    const primaryKey = normalizeWorkspacePathKey(ws.primaryPath);
    if (primaryKey) coveredKeys.add(primaryKey);
  }
  for (const p of hiddenPaths) {
    const key = normalizeWorkspacePathKey(p);
    if (key) coveredKeys.add(key);
  }

  const uncovered = new Set<string>();
  for (const conv of conversations) {
    if (conv.archived) continue;
    for (const p of conv.workspacePaths) {
      const key = normalizeWorkspacePathKey(p);
      if (key && !coveredKeys.has(key)) {
        uncovered.add(key);
      }
    }
  }
  if (uncovered.size === 0) return "";
  return [...uncovered].sort().join("\n");
}
