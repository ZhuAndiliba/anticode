export type PreviewKind = "artifact" | "markdown" | "html" | "image" | "text";

export type PreviewEntry = {
  path: string;
  name: string;
  kind: PreviewKind;
  updatedAt: number;
};

export const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico)$/i;
export const HTML_FILE_EXT_RE = /\.html?$/i;
export const MARKDOWN_FILE_EXT_RE = /\.(?:md|markdown|mdx)$/i;

const DEFAULT_PREVIEW_HISTORY_LIMIT = 12;
const LINE_HASH_RE = /#L\d+(?:-L?\d+)?$/i;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:\//;
const LEADING_SLASH_WINDOWS_DRIVE_RE = /^\/[a-zA-Z]:\//;
const DISALLOWED_PROTOCOL_RE = /^(?:https?|javascript|data|mailto|swarm|conversation):/i;
const ILLEGAL_PATH_CHARS_RE = /[<>{}*?|"'\r\n\u0000-\u001f\u007f]/;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BARE_BRAIN_PATH_RE =
  /(?:file:\/\/[^\s"'`<>()[\]{}|*?,;，。！？、；：“”‘’（）【】]+|(?:~\/|[a-zA-Z]:[\\/]|\/)[^\s"'`<>()[\]{}|*?,;，。！？、；：“”‘’（）【】]*?\.gemini[\\/][^\s"'`<>()[\]{}|*?,;，。！？、；：“”‘’（）【】]*?brain[\\/][^\s"'`<>()[\]{}|*?,;，。！？、；：“”‘’（）【】]+?)\.(?:md|markdown|mdx|html?|png|jpe?g|webp|gif|svg|bmp|ico)(?:#L\d+(?:-L?\d+)?)?/gi;
const BARE_PREV_FORBIDDEN_RE = /[A-Za-z0-9_./\\:@-]/;
const BARE_NEXT_FORBIDDEN_RE = /[A-Za-z0-9_-]/;

export function isBrainPathNormalized(normalizedPath: string): boolean {
  return (
    (normalizedPath.includes("/.gemini/") || normalizedPath.startsWith("~/.gemini/")) &&
    normalizedPath.includes("/brain/")
  );
}

/**
 * 规范化预览文件路径：去除 file:// 前缀、解码 URI 路径、统一为正斜杠并去除首尾空白。
 */
export function normalizePreviewPath(rawPath: string): string {
  let value = String(rawPath ?? "").trim();
  if (!value) return "";

  const isFileUri = /^file:\/\//i.test(value);
  if (isFileUri) {
    value = value.replace(/^file:\/\//i, "");
    if (/^localhost(?=[\\/])/i.test(value)) {
      value = value.slice("localhost".length);
    }
    value = value.split(/[?#]/)[0];
    try {
      value = decodeURIComponent(value);
    } catch {
      // 非合法百分号编码时保留原串
    }
  }

  value = value.replace(/\\/g, "/");

  if (isFileUri && LEADING_SLASH_WINDOWS_DRIVE_RE.test(value)) {
    value = value.slice(1);
  }

  if (!isFileUri) {
    value = value.replace(LINE_HASH_RE, "");
  }

  value = value.replace(/^\/{3,}/, "/").replace(/(?!^)\/{2,}/g, "/");
  if (value.length > 1 && !/^[a-zA-Z]:\/$/.test(value)) {
    value = value.replace(/\/+$/, "");
  }

  return value.trim();
}

/**
 * 从路径中提取可读文件名。
 */
export function extractPreviewName(rawPath: string): string {
  const normalized = normalizePreviewPath(rawPath);
  if (!normalized) return "";
  const clean = normalized.split(/[?#]/)[0];
  const segments = clean.split("/").filter(Boolean);
  if (segments.length === 0) return clean;
  return segments[segments.length - 1];
}

/**
 * 根据路径与扩展名判断预览类型。
 * 优先识别 HTML 与图片（即使位于 brain 目录下仍按网页/图片预览），
 * 其余 brain 目录文档归类为 artifact，普通 .md 归类为 markdown，其余为 text。
 */
export function classifyPreviewKind(rawPath: string): PreviewKind {
  const normalized = normalizePreviewPath(rawPath);
  const clean = normalized.split(/[?#]/)[0];
  if (HTML_FILE_EXT_RE.test(clean)) return "html";
  if (IMAGE_FILE_EXT_RE.test(clean)) return "image";
  if (isBrainPathNormalized(normalized)) return "artifact";
  if (MARKDOWN_FILE_EXT_RE.test(clean)) return "markdown";
  return "text";
}

/**
 * 按规范化路径去重并置顶，默认保留最近 12 条预览记录。
 */
export function upsertPreviewEntry(
  list: readonly PreviewEntry[],
  rawPath: string,
  limit = DEFAULT_PREVIEW_HISTORY_LIMIT,
  now = Date.now(),
): PreviewEntry[] {
  const normalized = normalizePreviewPath(rawPath);
  if (!normalized) return [...list];

  const maxItems = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_PREVIEW_HISTORY_LIMIT;
  if (maxItems === 0) return [];

  const nextEntry: PreviewEntry = {
    path: normalized,
    name: extractPreviewName(normalized),
    kind: classifyPreviewKind(normalized),
    updatedAt: Number.isFinite(now) ? now : Date.now(),
  };

  const seen = new Set<string>([normalized]);
  const deduped: PreviewEntry[] = [];
  for (const item of list) {
    const itemNorm = normalizePreviewPath(item.path);
    if (!itemNorm || seen.has(itemNorm)) continue;
    seen.add(itemNorm);
    deduped.push(
      item.path === itemNorm && item.name
        ? item
        : {
            ...item,
            path: itemNorm,
            name: item.name || extractPreviewName(itemNorm),
          },
    );
  }

  return [nextEntry, ...deduped].slice(0, maxItems);
}

function isLikelyValidBrainArtifactPath(rawCandidate: string, normalized: string): boolean {
  const trimmedRaw = rawCandidate.trim();
  if (!trimmedRaw || !normalized) return false;
  if (DISALLOWED_PROTOCOL_RE.test(trimmedRaw)) return false;

  const rawWithoutQueryHash = trimmedRaw.split(/[?#]/)[0];
  if (/[\\/]+$/.test(rawWithoutQueryHash)) return false;

  if (ILLEGAL_PATH_CHARS_RE.test(normalized) || normalized.includes("${")) return false;
  if (!isBrainPathNormalized(normalized)) return false;

  // 除 Windows 盘符外不应包含冒号（避免协议串或畸形路径）
  const colonCheckTarget = WINDOWS_DRIVE_PREFIX_RE.test(normalized)
    ? normalized.slice(2)
    : normalized;
  if (colonCheckTarget.includes(":")) return false;

  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg === "..." || seg.includes("...")) return false;
    if (seg.startsWith("$")) return false;
  }

  const brainIdx = normalized.indexOf("/brain/");
  if (brainIdx < 0) return false;
  const afterBrain = normalized.slice(brainIdx + "/brain/".length);
  const afterSegments = afterBrain.split("/").filter(Boolean);
  if (afterSegments.length === 0) return false;

  const fileName = afterSegments[afterSegments.length - 1];
  if (!fileName || !/[A-Za-z0-9\u4e00-\u9fff]/.test(fileName)) return false;
  // 仅包含会话 UUID 目录本身，不是具体产物文件
  if (afterSegments.length === 1 && UUID_SEGMENT_RE.test(fileName)) return false;

  return true;
}

type MarkdownLinkRange = {
  start: number;
  end: number;
  target: string;
};

function extractMarkdownLinks(text: string): MarkdownLinkRange[] {
  const results: MarkdownLinkRange[] = [];
  let i = 0;

  while (i < text.length) {
    const closeBracket = text.indexOf("](", i);
    if (closeBracket === -1) break;

    const targetStart = closeBracket + 2;
    let cursor = targetStart;
    while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) {
      cursor += 1;
    }
    if (cursor >= text.length) break;

    let rawTarget = "";
    let endPos = -1;

    if (text[cursor] === "<") {
      const closeAngle = text.indexOf(">", cursor + 1);
      if (closeAngle !== -1 && !/[\r\n]/.test(text.slice(cursor + 1, closeAngle))) {
        rawTarget = text.slice(cursor + 1, closeAngle).trim();
        let afterAngle = closeAngle + 1;
        while (afterAngle < text.length && text[afterAngle] !== ")" && text[afterAngle] !== "\n") {
          afterAngle += 1;
        }
        if (afterAngle < text.length && text[afterAngle] === ")") {
          endPos = afterAngle + 1;
        }
      }
    } else {
      let depth = 0;
      let j = cursor;
      let inQuote: string | null = null;
      while (j < text.length) {
        const ch = text[j];
        if (ch === "\n" || ch === "\r") break;
        if (inQuote) {
          if (ch === "\\" && j + 1 < text.length) {
            j += 2;
            continue;
          }
          if (ch === inQuote) inQuote = null;
          j += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          inQuote = ch;
          j += 1;
          continue;
        }
        if (ch === "(") {
          depth += 1;
          j += 1;
          continue;
        }
        if (ch === ")") {
          if (depth === 0) {
            endPos = j + 1;
            break;
          }
          depth -= 1;
          j += 1;
          continue;
        }
        j += 1;
      }

      if (endPos !== -1) {
        const inside = text.slice(cursor, endPos - 1).trim();
        // 剥离 Markdown 链接可选 title（例如 `file:///a/b.md "标题"`）
        const titleMatch = inside.match(/\s+(?:"[^"]*"|'[^']*')\s*$/);
        rawTarget = titleMatch ? inside.slice(0, titleMatch.index).trim() : inside;
      }
    }

    if (endPos !== -1 && rawTarget) {
      results.push({ start: targetStart, end: endPos, target: rawTarget });
      i = endPos;
    } else {
      i = targetStart;
    }
  }

  return results;
}

/**
 * 从助手回复 Markdown 中提取 brain 产物路径：
 * 1) Markdown 链接 `[label](file:///.../brain/...)`（含裸绝对/波浪线 brain 链接与图片语法）
 * 2) 正文中出现的 brain 下 `.md` / `.html` / 图片文件路径
 * 返回规范化后去重且保持原文出现顺序的路径数组，自动过滤明显非法或占位路径。
 */
export function collectArtifactPathsFromText(text: string): string[] {
  if (!text || typeof text !== "string") return [];

  const hits: Array<{ index: number; path: string }> = [];
  const linkRanges = extractMarkdownLinks(text);

  for (const link of linkRanges) {
    const t = link.target;
    if (
      !/^file:\/\//i.test(t) &&
      !t.startsWith("/") &&
      !t.startsWith("~/") &&
      !/^[a-zA-Z]:[\\/]/.test(t)
    ) {
      continue;
    }
    const normalized = normalizePreviewPath(t);
    if (isLikelyValidBrainArtifactPath(t, normalized)) {
      hits.push({ index: link.start, path: normalized });
    }
  }

  BARE_BRAIN_PATH_RE.lastIndex = 0;
  for (const match of text.matchAll(BARE_BRAIN_PATH_RE)) {
    const raw = match[0];
    const start = match.index ?? -1;
    if (start < 0) continue;

    // 已位于 Markdown 链接目标括号内时跳过，避免重复切分
    if (linkRanges.some((r) => start >= r.start && start < r.end)) continue;

    if (start > 0 && BARE_PREV_FORBIDDEN_RE.test(text[start - 1])) continue;

    const end = start + raw.length;
    if (end < text.length) {
      const nextCh = text[end];
      if (BARE_NEXT_FORBIDDEN_RE.test(nextCh)) continue;
      if (nextCh === "." && end + 1 < text.length && /[A-Za-z0-9]/.test(text[end + 1])) {
        continue;
      }
    }

    const normalized = normalizePreviewPath(raw);
    if (isLikelyValidBrainArtifactPath(raw, normalized)) {
      hits.push({ index: start, path: normalized });
    }
  }

  hits.sort((a, b) => a.index - b.index);

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const hit of hits) {
    if (seen.has(hit.path)) continue;
    seen.add(hit.path);
    ordered.push(hit.path);
  }
  return ordered;
}
