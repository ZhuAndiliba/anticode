import type { parseFileLocation } from "./paths";
import type { FileCandidateScope } from "./fileCandidates";

export type DroppedHostKind = "local" | "wsl" | "ssh";

export type ResolvedDroppedPath =
  | { kind: "citation"; citation: string; displayPath: string }
  | { kind: "attach_content"; reason: "remote_ssh" | "other_wsl_distro" };

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico)$/i;

export function isDroppedImagePath(rawPath: string): boolean {
  const clean = String(rawPath || "").trim().split(/[?#]/)[0];
  return IMAGE_EXT_RE.test(clean);
}

export function formatFileCitation(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  if (/\s/.test(trimmed)) {
    return `@"${trimmed}"`;
  }
  return `@${trimmed}`;
}

export function crossProjectCitation(citation: string, source: FileCandidateScope | undefined, target: FileCandidateScope | undefined, parse: typeof parseFileLocation) {
  if (!source?.project || !target?.project || source.host !== target.host) return;
  const token = citation.startsWith('@"') && citation.endsWith('"')
    ? citation.slice(2, -1) : /^@[^\s"]+$/.test(citation) ? citation.slice(1) : "";
  const { path, startLine } = parse(token);
  if (!path || /["\u0000-\u001f\u007f]/.test(path)) return;
  const absolute = /^(?:[a-z]:[\\/]|\/)/i.test(path) ? path : `${source.project}/${path.replace(/^\.\//, "")}`;
  const relative = toRelativeIfInside(absolute, target.project, /^[a-z]:/i.test(target.project));
  if (!relative || relative.split("/").some((segment) => !segment || segment === "." || segment === "..")) return;
  const lastSlash = relative.lastIndexOf("/");
  const suffix = startLine === undefined ? "" : token.slice(path.length);
  const directory = /[\\/]$/.test(path);
  return {
    parent: relative.slice(0, Math.max(0, lastSlash)),
    name: relative.slice(lastSlash + 1),
    citation: formatFileCitation(relative + (directory ? "/" : "") + suffix),
    directory: directory ? true : startLine !== undefined ? false : undefined,
  };
}

function normalizePosixSlashes(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

function toRelativeIfInside(targetPath: string, projectPath: string, caseInsensitive: boolean): string | null {
  const tNorm = normalizePosixSlashes(targetPath);
  const pNorm = normalizePosixSlashes(projectPath);
  if (!pNorm) return null;
  const tCmp = caseInsensitive ? tNorm.toLowerCase() : tNorm;
  const pCmp = caseInsensitive ? pNorm.toLowerCase() : pNorm;
  if (tCmp === pCmp) return ".";
  if (tCmp.startsWith(`${pCmp}/`)) {
    return tNorm.slice(pNorm.length + 1);
  }
  return null;
}

/**
 * Translates an OS file path dropped onto the desktop window into either:
 * - a host-accessible `@path` citation (preferring project-relative paths when inside `projectPath`), or
 * - `attach_content` when the target host cannot directly read the user's local filesystem (e.g. remote SSH).
 */
export function resolveDroppedPathForHost(
  rawPath: string,
  hostKind: DroppedHostKind,
  wslDistro?: string | null,
  projectPath?: string | null,
): ResolvedDroppedPath {
  const trimmed = String(rawPath || "").trim();
  const project = (projectPath || "").trim();

  if (hostKind === "ssh") {
    return { kind: "attach_content", reason: "remote_ssh" };
  }

  if (hostKind === "wsl") {
    // 1. Windows UNC path pointing into a WSL filesystem: \\wsl.localhost\<distro>\... or \\wsl$\<distro>\...
    const uncMatch = trimmed.match(/^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i);
    if (uncMatch) {
      const distroFromPath = uncMatch[1];
      const rest = (uncMatch[2] || "").replace(/\\/g, "/").replace(/^\/+/, "");
      const linuxPath = rest ? `/${rest}` : "/";
      if (
        wslDistro &&
        distroFromPath.toLowerCase() !== wslDistro.trim().toLowerCase()
      ) {
        return { kind: "attach_content", reason: "other_wsl_distro" };
      }
      const rel = project ? toRelativeIfInside(linuxPath, project, false) : null;
      const finalPath = rel && rel !== "." ? rel : linuxPath;
      return {
        kind: "citation",
        citation: formatFileCitation(finalPath),
        displayPath: finalPath,
      };
    }

    // 2. Windows drive path (e.g. C:\Users\foo\bar.txt) -> /mnt/c/Users/foo/bar.txt inside WSL
    const winDrive = trimmed.match(/^([a-zA-Z]):[\\/](.*)$/);
    if (winDrive) {
      const drive = winDrive[1].toLowerCase();
      const rest = winDrive[2].replace(/\\/g, "/").replace(/^\/+/, "");
      const linuxPath = rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
      const rel = project ? toRelativeIfInside(linuxPath, project, false) : null;
      const finalPath = rel && rel !== "." ? rel : linuxPath;
      return {
        kind: "citation",
        citation: formatFileCitation(finalPath),
        displayPath: finalPath,
      };
    }

    // 3. Already a POSIX path (e.g. running on Linux)
    const posix = trimmed.replace(/\\/g, "/");
    const rel = project ? toRelativeIfInside(posix, project, false) : null;
    const finalPath = rel && rel !== "." ? rel : posix;
    return {
      kind: "citation",
      citation: formatFileCitation(finalPath),
      displayPath: finalPath,
    };
  }

  // Local host (Windows / Linux / macOS)
  const isWin = /^[a-zA-Z]:[\\/]/.test(trimmed) || /^[a-zA-Z]:[\\/]/.test(project);
  const rel = project ? toRelativeIfInside(trimmed, project, isWin) : null;
  if (rel && rel !== ".") {
    return {
      kind: "citation",
      citation: formatFileCitation(rel),
      displayPath: rel,
    };
  }
  const normalized = trimmed.replace(/\\/g, "/");
  return {
    kind: "citation",
    citation: formatFileCitation(normalized),
    displayPath: normalized,
  };
}
