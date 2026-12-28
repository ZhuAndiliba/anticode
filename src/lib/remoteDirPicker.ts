export type HostDirEntry = {
  name: string;
  path: string;
  isSymlink: boolean;
  isHidden: boolean;
  readable: boolean;
};

export type HostDirListing = {
  currentPath: string;
  homePath: string;
  parentPath: string | null;
  quickRoots: string[];
  entries: HostDirEntry[];
  truncated: boolean;
  totalReturned: number;
  limit: number;
};

export type RemoteBreadcrumb = {
  label: string;
  path: string;
  isRoot?: boolean;
  isHome?: boolean;
};

export type RemoteBrowseErrorKind =
  | "notFound"
  | "notDir"
  | "permissionDenied"
  | "cancelled"
  | "timeout"
  | "unknown";

export type RemoteBrowseErrorInfo = {
  kind: RemoteBrowseErrorKind;
  message: string;
  cancelled: boolean;
  canFallbackHome: boolean;
};

export type ToggleRemotePathResult = {
  paths: string[];
  action: "added" | "removed" | "ignored-existing" | "ignored-invalid";
};

export const DIR_NOT_FOUND_PREFIX = "DIR_NOT_FOUND:";
export const DIR_NOT_A_DIRECTORY_PREFIX = "DIR_NOT_A_DIRECTORY:";
export const DIR_PERMISSION_DENIED_PREFIX = "DIR_PERMISSION_DENIED:";
export const SSH_AUTH_CANCELLED_MARKER = "已取消 SSH 交互式认证";
export const HOST_KEY_CANCELLED_MARKER = "已取消 SSH 主机指纹验证";

function stripWindowsExtendedPrefix(raw: string): string {
  if (/^(?:\\\\\?\\unc\\|\/\/\?\/unc\/)/i.test(raw)) {
    return `\\\\${raw.slice(8)}`;
  }
  if (/^(?:\\\\\?\\|\/\/\?\/)[a-zA-Z]:/.test(raw)) {
    return raw.slice(4);
  }
  return raw;
}

export function isWindowsDrivePath(raw: string): boolean {
  return /^[a-zA-Z]:(?:[\\/]|$)/.test(raw);
}

export function isUncPath(raw: string): boolean {
  return /^\\\\[^\\/]/.test(raw) || /^\/\/[^\\/]/.test(raw);
}

function collapseForwardSlashes(raw: string): string {
  return raw.replace(/\/+/g, "/");
}

function collapseBackslashes(raw: string): string {
  return raw.replace(/\\+/g, "\\");
}

/**
 * Normalizes a directory path for browsing/display while keeping POSIX vs Windows
 * separator conventions intact.
 */
export function normalizeRemotePath(rawPath: string): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";

  const raw = stripWindowsExtendedPrefix(trimmed);

  if (raw === "~" || raw === "~/" || /^~\/+$/.test(raw)) {
    return "~";
  }
  if (raw.startsWith("~/")) {
    const rest = collapseForwardSlashes(raw.slice(2)).replace(/^\/+/, "").replace(/\/+$/, "");
    return rest ? `~/${rest}` : "~";
  }

  if (isWindowsDrivePath(raw)) {
    const drive = raw[0].toUpperCase();
    const afterDrive = raw.slice(2).replace(/\//g, "\\");
    const rest = collapseBackslashes(afterDrive).replace(/^\\+/, "").replace(/\\+$/, "");
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  }

  if (isUncPath(raw)) {
    const rest = collapseBackslashes(raw.replace(/\//g, "\\").replace(/^\\+/, "")).replace(/\\+$/, "");
    return rest ? `\\\\${rest}` : "\\\\";
  }

  if (raw.startsWith("/")) {
    const collapsed = collapseForwardSlashes(raw);
    if (collapsed === "/") return "/";
    return collapsed.replace(/\/+$/, "") || "/";
  }

  const collapsed = collapseForwardSlashes(raw);
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/**
 * Canonical comparison key matching `normalizeWorkspacePathKey` / Rust `normalize_project_path_key`.
 */
export function remotePathComparisonKey(rawPath: string): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  const raw = stripWindowsExtendedPrefix(trimmed);

  if (isWindowsDrivePath(raw)) {
    let normalized = collapseForwardSlashes(raw.replace(/\\/g, "/"));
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
    const rest = collapseForwardSlashes(raw.replace(/^[\\/]+/, "").replace(/\\/g, "/")).replace(/\/+$/, "");
    return rest ? `//${rest.toLowerCase()}` : "//";
  }

  if (!raw.startsWith("/") && raw.includes("\\")) {
    let normalized = collapseForwardSlashes(raw.replace(/\\/g, "/"));
    while (normalized.length > 1 && normalized.endsWith("/")) {
      normalized = normalized.slice(0, -1);
    }
    return normalized.toLowerCase();
  }

  let normalized = collapseForwardSlashes(raw);
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function joinRemotePath(parent: string, child: string): string {
  const normParent = normalizeRemotePath(parent);
  const cleanChild = String(child ?? "").trim().replace(/^[\\/]+/, "").replace(/[\\/]+$/, "");
  if (!normParent) return cleanChild;
  if (!cleanChild) return normParent;

  if (isWindowsDrivePath(normParent) || isUncPath(normParent)) {
    const sepChild = collapseBackslashes(cleanChild.replace(/\//g, "\\"));
    return normParent.endsWith("\\") ? `${normParent}${sepChild}` : `${normParent}\\${sepChild}`;
  }

  const sepChild = collapseForwardSlashes(cleanChild.replace(/\\/g, "/"));
  if (normParent === "/") return `/${sepChild}`;
  return `${normParent}/${sepChild}`;
}

export function getRemoteParentPath(rawPath: string): string | null {
  const normalized = normalizeRemotePath(rawPath);
  if (!normalized || normalized === "/" || normalized === "~") {
    return null;
  }

  if (isWindowsDrivePath(normalized)) {
    if (/^[a-zA-Z]:\\$/.test(normalized)) return null;
    const idx = normalized.lastIndexOf("\\");
    if (idx <= 2) return `${normalized.slice(0, 2)}\\`;
    return normalized.slice(0, idx);
  }

  if (isUncPath(normalized)) {
    const parts = normalized.slice(2).split("\\").filter(Boolean);
    if (parts.length <= 2) return null;
    return `\\\\${parts.slice(0, -1).join("\\")}`;
  }

  if (normalized.startsWith("~/")) {
    const parts = normalized.slice(2).split("/").filter(Boolean);
    if (parts.length <= 1) return "~";
    return `~/${parts.slice(0, -1).join("/")}`;
  }

  if (normalized.startsWith("/")) {
    const idx = normalized.lastIndexOf("/");
    if (idx <= 0) return "/";
    return normalized.slice(0, idx);
  }

  return null;
}

export function remotePathBasename(rawPath: string): string {
  const normalized = normalizeRemotePath(rawPath);
  if (!normalized) return "";
  if (normalized === "/") return "/";
  if (/^[a-zA-Z]:\\$/.test(normalized)) return normalized;
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : normalized;
}

export function buildRemoteBreadcrumbs(
  currentPath: string,
  homePath?: string | null,
): RemoteBreadcrumb[] {
  const normalized = normalizeRemotePath(currentPath);
  if (!normalized) return [];

  const homeKey = homePath ? remotePathComparisonKey(homePath) : "";

  if (isWindowsDrivePath(normalized)) {
    const root = `${normalized.slice(0, 2)}\\`;
    const segments = normalized.slice(3).split("\\").filter(Boolean);
    const out: RemoteBreadcrumb[] = [
      {
        label: root,
        path: root,
        isRoot: true,
        isHome: Boolean(homeKey) && remotePathComparisonKey(root) === homeKey,
      },
    ];
    let acc = root;
    for (const seg of segments) {
      acc = acc.endsWith("\\") ? `${acc}${seg}` : `${acc}\\${seg}`;
      out.push({
        label: seg,
        path: acc,
        isHome: Boolean(homeKey) && remotePathComparisonKey(acc) === homeKey,
      });
    }
    return out;
  }

  if (isUncPath(normalized)) {
    const parts = normalized.slice(2).split("\\").filter(Boolean);
    if (parts.length === 0) return [];
    const rootCount = Math.min(2, parts.length);
    const root = `\\\\${parts.slice(0, rootCount).join("\\")}`;
    const out: RemoteBreadcrumb[] = [
      {
        label: root,
        path: root,
        isRoot: true,
        isHome: Boolean(homeKey) && remotePathComparisonKey(root) === homeKey,
      },
    ];
    let acc = root;
    for (const seg of parts.slice(rootCount)) {
      acc = `${acc}\\${seg}`;
      out.push({
        label: seg,
        path: acc,
        isHome: Boolean(homeKey) && remotePathComparisonKey(acc) === homeKey,
      });
    }
    return out;
  }

  if (normalized.startsWith("/")) {
    const segments = normalized.split("/").filter(Boolean);
    const out: RemoteBreadcrumb[] = [
      {
        label: "/",
        path: "/",
        isRoot: true,
        isHome: Boolean(homeKey) && remotePathComparisonKey("/") === homeKey,
      },
    ];
    let acc = "";
    for (const seg of segments) {
      acc = `${acc}/${seg}`;
      out.push({
        label: seg,
        path: acc,
        isHome: Boolean(homeKey) && remotePathComparisonKey(acc) === homeKey,
      });
    }
    return out;
  }

  return [{ label: normalized, path: normalized }];
}

function entryHiddenFlag(entry: HostDirEntry): boolean {
  return Boolean(entry.isHidden) || entry.name.startsWith(".");
}

function compareEntryNames(a: HostDirEntry, b: HostDirEntry): number {
  const aHidden = entryHiddenFlag(a) ? 1 : 0;
  const bHidden = entryHiddenFlag(b) ? 1 : 0;
  if (aHidden !== bHidden) return aHidden - bHidden;
  const aLower = a.name.toLowerCase();
  const bLower = b.name.toLowerCase();
  if (aLower !== bLower) return aLower < bLower ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return 0;
}

export function filterAndSortDirEntries(
  entries: readonly HostDirEntry[],
  rawQuery: string,
  showHidden: boolean,
): HostDirEntry[] {
  const query = String(rawQuery ?? "").trim().toLowerCase();
  const visible = entries.filter((entry) => showHidden || !entryHiddenFlag(entry));

  if (!query) {
    return visible.slice().sort(compareEntryNames);
  }

  const matched: Array<{ entry: HostDirEntry; rank: number }> = [];
  for (const entry of visible) {
    const lower = entry.name.toLowerCase();
    if (lower === query) {
      matched.push({ entry, rank: 0 });
    } else if (lower.startsWith(query)) {
      matched.push({ entry, rank: 1 });
    } else if (lower.includes(query)) {
      matched.push({ entry, rank: 2 });
    }
  }

  matched.sort((a, b) => a.rank - b.rank || compareEntryNames(a.entry, b.entry));
  return matched.map((item) => item.entry);
}

function isUsableInitialPath(path: string, allowWindowsPaths: boolean): boolean {
  if (!path) return false;
  if (path === "~" || path.startsWith("~/") || path.startsWith("/")) return true;
  if (allowWindowsPaths && (isWindowsDrivePath(path) || isUncPath(path))) return true;
  return false;
}

/**
 * Picks the best initial directory when opening the remote directory picker:
 * 1. Valid manual path typed by user;
 * 2. Parent directory of the workspace's primary path (so sibling repos are right there);
 * 3. `undefined` to let backend start at remote `$HOME`.
 */
export function resolveInitialBrowsePath(
  manualInput: string,
  primaryPath: string,
  hostKind?: "local" | "wsl" | "ssh",
): string | undefined {
  const allowWindows = hostKind === "local";

  const manual = normalizeRemotePath(manualInput);
  if (isUsableInitialPath(manual, allowWindows)) {
    return manual;
  }

  const primary = normalizeRemotePath(primaryPath);
  if (isUsableInitialPath(primary, allowWindows)) {
    const parent = getRemoteParentPath(primary);
    return parent ?? primary;
  }

  return undefined;
}

export function isRemotePathSelected(paths: readonly string[], targetPath: string): boolean {
  const key = remotePathComparisonKey(targetPath);
  if (!key) return false;
  return paths.some((item) => remotePathComparisonKey(item) === key);
}

export function toggleSelectedRemotePath(
  selected: readonly string[],
  existing: readonly string[],
  candidatePath: string,
): ToggleRemotePathResult {
  const cleaned = normalizeRemotePath(candidatePath);
  const key = remotePathComparisonKey(cleaned);
  if (!cleaned || !key) {
    return { paths: selected.slice(), action: "ignored-invalid" };
  }

  if (isRemotePathSelected(existing, cleaned)) {
    return { paths: selected.slice(), action: "ignored-existing" };
  }

  const idx = selected.findIndex((item) => remotePathComparisonKey(item) === key);
  if (idx >= 0) {
    return {
      paths: selected.filter((_, i) => i !== idx),
      action: "removed",
    };
  }

  return {
    paths: [...selected, cleaned],
    action: "added",
  };
}

export function removeSelectedRemotePath(
  selected: readonly string[],
  targetPath: string,
): string[] {
  const key = remotePathComparisonKey(targetPath);
  if (!key) return selected.slice();
  return selected.filter((item) => remotePathComparisonKey(item) !== key);
}

export function buildDirCacheKey(
  host: string,
  path: string | null | undefined,
  includeHidden: boolean,
): string {
  const normalized = path ? normalizeRemotePath(path) : "";
  return `${host}::${normalized || "~"}::${includeHidden ? "1" : "0"}`;
}

export function moveListFocusIndex(currentIndex: number, length: number, delta: number): number {
  if (length <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= length) {
    return delta >= 0 ? 0 : length - 1;
  }
  const next = currentIndex + delta;
  if (next < 0) return 0;
  if (next >= length) return length - 1;
  return next;
}

function extractRawErrorMessage(err: unknown): string {
  if (typeof err === "string") return err.trim();
  if (err instanceof Error) return err.message.trim();
  return String(err ?? "").trim();
}

function stripPrefixMessage(raw: string, prefix: string): string {
  const idx = raw.indexOf(prefix);
  if (idx < 0) return raw;
  return raw.slice(idx + prefix.length).trim();
}

export function classifyRemoteBrowseError(err: unknown): RemoteBrowseErrorInfo {
  const raw = extractRawErrorMessage(err);
  const lower = raw.toLowerCase();

  if (
    raw.includes(SSH_AUTH_CANCELLED_MARKER)
    || raw.includes(HOST_KEY_CANCELLED_MARKER)
  ) {
    return {
      kind: "cancelled",
      message: raw,
      cancelled: true,
      canFallbackHome: false,
    };
  }

  if (
    raw.includes(DIR_NOT_FOUND_PREFIX)
    || raw.includes("目录不存在")
    || lower.includes("no such file or directory")
  ) {
    return {
      kind: "notFound",
      message: stripPrefixMessage(raw, DIR_NOT_FOUND_PREFIX) || "目标目录不存在。",
      cancelled: false,
      canFallbackHome: true,
    };
  }

  if (
    raw.includes(DIR_NOT_A_DIRECTORY_PREFIX)
    || raw.includes("不是目录")
    || lower.includes("not a directory")
  ) {
    return {
      kind: "notDir",
      message: stripPrefixMessage(raw, DIR_NOT_A_DIRECTORY_PREFIX) || "该路径不是有效目录。",
      cancelled: false,
      canFallbackHome: true,
    };
  }

  if (
    raw.includes(DIR_PERMISSION_DENIED_PREFIX)
    || raw.includes("无权访问")
    || raw.includes("权限不足")
    || lower.includes("permission denied")
  ) {
    return {
      kind: "permissionDenied",
      message: stripPrefixMessage(raw, DIR_PERMISSION_DENIED_PREFIX) || "无权访问该目录。",
      cancelled: false,
      canFallbackHome: true,
    };
  }

  if (
    lower.includes("timed out")
    || lower.includes("timeout")
    || raw.includes("超时")
  ) {
    return {
      kind: "timeout",
      message: raw || "读取远端目录超时，请检查网络连接后重试。",
      cancelled: false,
      canFallbackHome: false,
    };
  }

  return {
    kind: "unknown",
    message: raw || "读取远端目录失败。",
    cancelled: false,
    canFallbackHome: false,
  };
}
