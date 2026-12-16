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

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
