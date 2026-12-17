export const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export function pathBasename(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, "");
  if (!cleaned) return rawPath || "/";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : cleaned;
}

export function splitFilePath(raw: string): { name: string; dir: string } {
  const norm = raw.replace(/\\/g, "/");
  const slash = norm.lastIndexOf("/");
  if (slash < 0) return { name: norm, dir: "" };
  return { name: norm.slice(slash + 1), dir: norm.slice(0, slash) };
}

export function parseFileLocation(input: string): { path: string; startLine?: number; endLine?: number; column?: number } {
  const path = input.trim();
  const range = /^(.+)#L([1-9]\d*)(?:-L?([1-9]\d*))?$/i.exec(path);
  const colon = range ? null : /^(.*?):([1-9]\d*)(?::([1-9]\d*))?$/.exec(path);
  const match = range ?? colon;
  if (!match || !match[1] || (colon && /^[a-z]$/i.test(match[1]))) return { path };
  const startLine = Number(match[2]);
  const last = match[3] ? Number(match[3]) : undefined;
  if (!Number.isSafeInteger(startLine) || (last !== undefined && !Number.isSafeInteger(last))) return { path };
  return { path: match[1], startLine, ...(range ? { endLine: last } : { column: last }) };
}

export function terminalFileLocations(line: string) {
  const tokens = /(?:^|[\s([{])((?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"'<>|;(){}\[\]]+?)(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?))(?=$|[\s),;:\]}])/gi;
  return [...line.matchAll(tokens)].flatMap((match) => {
    const text = match[1];
    const location = parseFileLocation(text);
    const path = location.path.replace(/^(["'])(.*)\1$/, "$2");
    if (!location.startLine || !path || /[\u0000-\u001f\u007f]/.test(path) ||
        path.includes("://") || path.startsWith("//") || (!/[\\/.]/.test(path))) return [];
    const start = match.index + match[0].length - text.length;
    return [{ ...location, path, text, start, end: start + text.length }];
  });
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractCitationDisplayPath(citation: string): string {
    const raw = citation.startsWith("@") ? citation.slice(1) : citation;
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      return raw.slice(1, -1);
    }
    return raw;
  }

export function toProjectRelativePath(project: string, rawPath: string): string | null {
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
