export const MERMAID_MAX_LINES = 200;
export const MERMAID_MAX_CHARS = 16_000;
export const MERMAID_STREAM_QUIET_MS = 3_000;
export const MERMAID_VERTICAL_ASPECT_THRESHOLD = 1.8;
export const MERMAID_VERTICAL_HEIGHT_THRESHOLD = 480;
export const MERMAID_DEFAULT_CACHE_CAPACITY = 64;

export type MermaidGuardReason = "empty" | "too-many-lines" | "too-many-chars";

export type MermaidGuardResult =
  | {
      ok: true;
      lines: number;
      chars: number;
    }
  | {
      ok: false;
      reason: MermaidGuardReason;
      lines: number;
      chars: number;
    };

export type MermaidGuardLimits = {
  maxLines?: number;
  maxChars?: number;
};

export type MermaidDimensions = {
  width: number;
  height: number;
};

export type MermaidThemePalette = {
  resolved: "light" | "dark";
  bgCanvas: string;
  bgSurface: string;
  bgSubtle: string;
  textPrimary: string;
  textSecondary: string;
  borderDefault: string;
  accent: string;
  fontSans: string;
};

export type MermaidLruCache<T> = {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  readonly size: number;
};

export type PngExportGeometry = {
  canvasWidth: number;
  canvasHeight: number;
  drawX: number;
  drawY: number;
  drawWidth: number;
  drawHeight: number;
  scale: number;
};

const SERIES_LIGHT = [
  "#d9a55b",
  "#7fa37a",
  "#6f97c4",
  "#c7807a",
  "#9a87c2",
  "#5fa6a0",
  "#c49a6c",
  "#8e9aaf",
  "#b5895f",
  "#7aa6c2",
  "#a3a36b",
  "#b07aa1",
] as const;

const SERIES_DARK = [
  "#c4975a",
  "#6f9470",
  "#5f86b3",
  "#b5706b",
  "#8a78b0",
  "#56968f",
  "#b08a5f",
  "#7d889c",
  "#a37a52",
  "#6a95b0",
  "#929260",
  "#9e6c90",
] as const;

export function countMermaidLines(code: string): number {
  if (!code) return 0;
  return code.split(/\r\n|\r|\n/).length;
}

/**
 * 校验 Mermaid 源码是否处于安全渲染阈值内（默认不超过 200 行且不超过 16,000 字符）。
 */
export function checkMermaidGuard(
  code: string,
  limits: MermaidGuardLimits = {},
): MermaidGuardResult {
  const maxLines = limits.maxLines ?? MERMAID_MAX_LINES;
  const maxChars = limits.maxChars ?? MERMAID_MAX_CHARS;
  const chars = code.length;
  const lines = countMermaidLines(code);

  if (code.trim().length === 0) {
    return { ok: false, reason: "empty", lines, chars };
  }
  if (chars > maxChars) {
    return { ok: false, reason: "too-many-chars", lines, chars };
  }
  if (lines > maxLines) {
    return { ok: false, reason: "too-many-lines", lines, chars };
  }
  return { ok: true, lines, chars };
}

/**
 * 找到跳过可选 YAML frontmatter、空行、单行注释（%% ...）与多行指令（%%{...}%%）后的
 * 第一条有效 Mermaid 语句所在行的起止索引。
 */
function findHeaderLineRange(code: string): { start: number; end: number } | null {
  const len = code.length;
  let cursor = 0;

  // 1. 跳过开头空白行与可选 YAML frontmatter（--- ... ---）
  let probe = 0;
  while (probe < len) {
    const nl = code.indexOf("\n", probe);
    const lineEnd = nl === -1 ? len : nl;
    const rawLine = code.slice(probe, lineEnd).replace(/\r$/, "");
    if (rawLine.trim() === "") {
      probe = nl === -1 ? len : nl + 1;
      continue;
    }
    if (/^[ \t]*---[ \t]*$/.test(rawLine)) {
      let fmCursor = nl === -1 ? len : nl + 1;
      let closed = false;
      while (fmCursor < len) {
        const fmNl = code.indexOf("\n", fmCursor);
        const fmEnd = fmNl === -1 ? len : fmNl;
        const fmLine = code.slice(fmCursor, fmEnd).replace(/\r$/, "");
        fmCursor = fmNl === -1 ? len : fmNl + 1;
        if (/^[ \t]*---[ \t]*$/.test(fmLine)) {
          closed = true;
          break;
        }
      }
      cursor = closed ? fmCursor : probe;
    } else {
      cursor = probe;
    }
    break;
  }

  // 2. 跳过空行、%% 注释行、单行/多行 %%{...}%% 指令
  let inDirective = false;
  while (cursor < len) {
    const nl = code.indexOf("\n", cursor);
    const lineEnd = nl === -1 ? len : nl;
    const rawLine = code.slice(cursor, lineEnd).replace(/\r$/, "");
    const trimmed = rawLine.trim();

    if (inDirective) {
      if (trimmed.includes("}%%")) {
        inDirective = false;
      }
      cursor = nl === -1 ? len : nl + 1;
      continue;
    }

    if (trimmed === "") {
      cursor = nl === -1 ? len : nl + 1;
      continue;
    }

    if (trimmed.startsWith("%%{")) {
      if (!trimmed.includes("}%%")) {
        inDirective = true;
      }
      cursor = nl === -1 ? len : nl + 1;
      continue;
    }

    if (trimmed.startsWith("%%")) {
      cursor = nl === -1 ? len : nl + 1;
      continue;
    }

    return { start: cursor, end: lineEnd };
  }

  return null;
}

const FLOWCHART_HEADER_RE =
  /^([ \t]*(?:flowchart|graph))(?:[ \t]+(TD|TB|BT))?([ \t]*;?[ \t]*(?:%%.*)?)\r?$/;

/**
 * 将竖向 flowchart / graph（缺省方向、TD、TB、BT）安全改写为横向（LR / RL）。
 * 仅作用于图头声明行，绝不修改字符串字面量、节点文本、注释或其他图类型。
 */
export function rewriteFlowchartToHorizontal(code: string): string | null {
  const range = findHeaderLineRange(code);
  if (!range) return null;

  const rawLine = code.slice(range.start, range.end);
  const hasCr = rawLine.endsWith("\r");
  const line = hasCr ? rawLine.slice(0, -1) : rawLine;

  const match = FLOWCHART_HEADER_RE.exec(line);
  if (!match) return null;

  const [, keyword, direction, trailing] = match;
  const targetDir = direction === "BT" ? "RL" : "LR";
  const replacedLine = `${keyword} ${targetDir}${trailing}${hasCr ? "\r" : ""}`;
  return code.slice(0, range.start) + replacedLine + code.slice(range.end);
}

/**
 * 判断竖版渲染结果是否明显过高，值得试算横向布局。
 */
export function shouldTryHorizontalLayout(
  dim: MermaidDimensions,
  options: { aspectRatioThreshold?: number; minHeight?: number } = {},
): boolean {
  const aspectThreshold =
    options.aspectRatioThreshold ?? MERMAID_VERTICAL_ASPECT_THRESHOLD;
  const minHeight = options.minHeight ?? MERMAID_VERTICAL_HEIGHT_THRESHOLD;
  if (!(dim.width > 0) || !(dim.height > 0)) return false;
  return dim.height > minHeight && dim.height / dim.width > aspectThreshold;
}

/**
 * 在竖版与横向试算结果间择优：要求横向在容器宽度下明显更矮，同时文字不被缩得过小。
 */
export function shouldPreferHorizontalLayout(
  vertical: MermaidDimensions,
  horizontal: MermaidDimensions,
  containerWidth: number,
): boolean {
  if (
    !(vertical.width > 0) ||
    !(vertical.height > 0) ||
    !(horizontal.width > 0) ||
    !(horizontal.height > 0)
  ) {
    return false;
  }

  const scaleOf = (d: MermaidDimensions) =>
    containerWidth > 0 ? Math.min(1, containerWidth / d.width) : 1;

  const verticalRenderedH = vertical.height * scaleOf(vertical);
  const horizontalScale = scaleOf(horizontal);
  const horizontalRenderedH = horizontal.height * horizontalScale;

  if (horizontalScale < 0.65) return false;
  if (horizontal.height / horizontal.width >= vertical.height / vertical.width) {
    return false;
  }
  return horizontalRenderedH < verticalRenderedH * 0.85;
}

/**
 * 将常见浏览器计算色（rgb/rgba/color(srgb)/hex）规范为 Mermaid 可可靠解析的 rgb(...) 或 hex。
 */
export function normalizeCssColorToRgb(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;

  const rgbaMatch =
    /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/i.exec(
      trimmed,
    );
  if (rgbaMatch) {
    const r = clampChannel(Number(rgbaMatch[1]));
    const g = clampChannel(Number(rgbaMatch[2]));
    const b = clampChannel(Number(rgbaMatch[3]));
    return `rgb(${r}, ${g}, ${b})`;
  }

  const srgbMatch =
    /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*[\d.]+%?)?\s*\)$/i.exec(
      trimmed,
    );
  if (srgbMatch) {
    const r = clampChannel(Number(srgbMatch[1]) * 255);
    const g = clampChannel(Number(srgbMatch[2]) * 255);
    const b = clampChannel(Number(srgbMatch[3]) * 255);
    return `rgb(${r}, ${g}, ${b})`;
  }

  const hex3 = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (hex3) {
    const [r, g, b] = hex3[1].split("").map((ch) => parseInt(ch + ch, 16));
    return `rgb(${r}, ${g}, ${b})`;
  }

  const hex6 = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(trimmed);
  if (hex6) {
    const hex = hex6[1];
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return `rgb(${r}, ${g}, ${b})`;
  }

  return fallback;
}

function clampChannel(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

/**
 * 构造喂给 Mermaid `base` 主题的完整 `themeVariables`。
 */
export function buildMermaidThemeVariables(
  palette: MermaidThemePalette,
): Record<string, unknown> {
  const isDark = palette.resolved === "dark";
  const series = isDark ? SERIES_DARK : SERIES_LIGHT;
  const pieLabelColor = isDark ? "#f4f4f5" : "#18181b";
  const scales: Record<string, string> = {};

  series.forEach((color, idx) => {
    scales[`pie${idx + 1}`] = color;
    scales[`cScale${idx}`] = color;
    scales[`cScaleLabel${idx}`] = pieLabelColor;
  });

  return {
    ...scales,
    darkMode: isDark,
    dropShadow: "none",
    nodeShadow: false,
    background: palette.bgCanvas,
    fontFamily: palette.fontSans,
    fontSize: "13px",
    primaryColor: palette.bgSurface,
    mainBkg: palette.bgSurface,
    secondaryColor: palette.bgSubtle,
    tertiaryColor: palette.bgCanvas,
    primaryTextColor: palette.textPrimary,
    secondaryTextColor: palette.textPrimary,
    tertiaryTextColor: palette.textPrimary,
    nodeTextColor: palette.textPrimary,
    textColor: palette.textPrimary,
    titleColor: palette.textPrimary,
    primaryBorderColor: palette.accent,
    secondaryBorderColor: palette.borderDefault,
    tertiaryBorderColor: palette.borderDefault,
    nodeBorder: palette.accent,
    lineColor: palette.textSecondary,
    arrowheadColor: palette.textSecondary,
    clusterBkg: palette.bgSubtle,
    clusterBorder: palette.borderDefault,
    edgeLabelBackground: palette.bgCanvas,
    actorBkg: palette.bgSurface,
    actorBorder: palette.accent,
    actorTextColor: palette.textPrimary,
    actorLineColor: palette.borderDefault,
    signalColor: palette.textPrimary,
    signalTextColor: palette.textPrimary,
    labelBoxBkgColor: palette.bgSurface,
    labelBoxBorderColor: palette.accent,
    labelTextColor: palette.textPrimary,
    loopTextColor: palette.textPrimary,
    noteBkgColor: palette.bgSubtle,
    noteBorderColor: palette.borderDefault,
    noteTextColor: palette.textPrimary,
    activationBkgColor: palette.bgSubtle,
    activationBorderColor: palette.accent,
    pieStrokeColor: palette.bgCanvas,
    pieStrokeWidth: "2px",
    pieOuterStrokeColor: palette.borderDefault,
    pieOuterStrokeWidth: "1px",
    pieOpacity: "1",
    pieSectionTextColor: pieLabelColor,
    pieTitleTextColor: palette.textPrimary,
    pieLegendTextColor: palette.textPrimary,
    xyChart: {
      plotColorPalette: series.join(", "),
      backgroundColor: palette.bgCanvas,
      titleColor: palette.textPrimary,
    },
  };
}

/**
 * 生成主题色签名：任何主题模式或主题插件 CSS 变量变化都会改变签名。
 */
export function buildMermaidPaletteSignature(palette: MermaidThemePalette): string {
  return [
    palette.resolved,
    palette.bgCanvas,
    palette.bgSurface,
    palette.bgSubtle,
    palette.textPrimary,
    palette.textSecondary,
    palette.borderDefault,
    palette.accent,
    palette.fontSans,
  ].join("|");
}

/**
 * 生成包含主题色签名与布局变体的缓存键。
 */
export function buildMermaidCacheKey(
  code: string,
  palette: MermaidThemePalette,
  variant: "default" | "horizontal" = "default",
): string {
  return `${variant}\u0000${buildMermaidPaletteSignature(palette)}\u0000${code}`;
}

/**
 * 轻量 LRU 缓存：命中时刷新活跃度，超容量时淘汰最久未使用的条目。
 */
export function createMermaidLruCache<T>(
  maxEntries = MERMAID_DEFAULT_CACHE_CAPACITY,
): MermaidLruCache<T> {
  const capacity = Math.max(1, Math.floor(maxEntries));
  const store = new Map<string, T>();

  return {
    get(key: string): T | undefined {
      if (!store.has(key)) return undefined;
      const value = store.get(key) as T;
      store.delete(key);
      store.set(key, value);
      return value;
    },
    set(key: string, value: T): void {
      if (store.has(key)) {
        store.delete(key);
      } else if (store.size >= capacity) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) {
          store.delete(oldestKey);
        }
      }
      store.set(key, value);
    },
    has(key: string): boolean {
      return store.has(key);
    },
    delete(key: string): boolean {
      return store.delete(key);
    },
    clear(): void {
      store.clear();
    },
    get size(): number {
      return store.size;
    },
  };
}

/**
 * 从 SVG 根标签解析其固有宽高（优先 `viewBox`，其次像素 `width`/`height`）。
 */
export function parseSvgDimensions(svg: string): MermaidDimensions | null {
  const openTagMatch = /<svg\b[^>]*>/i.exec(svg);
  if (!openTagMatch) return null;
  const openTag = openTagMatch[0];

  const viewBoxMatch = /\bviewBox\s*=\s*(["'])([^"']+)\1/i.exec(openTag);
  if (viewBoxMatch) {
    const parts = viewBoxMatch[2]
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (
      parts.length === 4 &&
      parts.every((n) => Number.isFinite(n)) &&
      parts[2] > 0 &&
      parts[3] > 0
    ) {
      return { width: parts[2], height: parts[3] };
    }
  }

  const width = parseSvgLengthAttr(openTag, "width");
  const height = parseSvgLengthAttr(openTag, "height");
  if (width !== null && height !== null && width > 0 && height > 0) {
    return { width, height };
  }

  return null;
}

function parseSvgLengthAttr(openTag: string, attrName: string): number | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(["'])([^"']+)\\1`, "i");
  const m = re.exec(openTag);
  if (!m) return null;
  const raw = m[2].trim();
  if (raw.endsWith("%")) return null;
  const numMatch = /^([\d.]+)(?:px)?$/i.exec(raw);
  if (!numMatch) return null;
  const n = Number(numMatch[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 为导出 PNG 规范化 SVG：确保 `xmlns`、数值 `width`/`height` 与 `viewBox` 齐全。
 */
export function prepareSvgForExport(
  svg: string,
  options: { width?: number; height?: number } = {},
): { svg: string; width: number; height: number } | null {
  const openTagMatch = /<svg\b[^>]*>/i.exec(svg);
  if (!openTagMatch) return null;

  const parsed = parseSvgDimensions(svg);
  const width = options.width && options.width > 0 ? options.width : parsed?.width ?? 0;
  const height = options.height && options.height > 0 ? options.height : parsed?.height ?? 0;
  if (!(width > 0) || !(height > 0)) return null;

  let openTag = openTagMatch[0];
  if (!/\bxmlns\s*=/i.test(openTag)) {
    openTag = openTag.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  openTag = upsertSvgAttr(openTag, "width", `${Math.ceil(width)}`);
  openTag = upsertSvgAttr(openTag, "height", `${Math.ceil(height)}`);
  if (!/\bviewBox\s*=/i.test(openTag)) {
    openTag = upsertSvgAttr(openTag, "viewBox", `0 0 ${width} ${height}`);
  }

  const normalized =
    svg.slice(0, openTagMatch.index) +
    openTag +
    svg.slice(openTagMatch.index + openTagMatch[0].length);

  return { svg: normalized, width, height };
}

function upsertSvgAttr(openTag: string, name: string, value: string): string {
  const re = new RegExp(`\\b${name}\\s*=\\s*(["'])[^"']*\\1`, "i");
  if (re.test(openTag)) {
    return openTag.replace(re, `${name}="${value}"`);
  }
  return openTag.replace(/>$/, ` ${name}="${value}">`);
}

/**
 * 计算导出 PNG 时的 Canvas 像素尺寸与绘制区域，带最大边长保护防止大图表 OOM。
 */
export function computePngExportGeometry(
  dim: MermaidDimensions,
  options: { scale?: number; padding?: number; maxDimension?: number } = {},
): PngExportGeometry {
  const requestedScale = Math.max(1, options.scale ?? 2);
  const padding = Math.max(0, options.padding ?? 24);
  const maxDimension = Math.max(256, options.maxDimension ?? 4096);

  const rawWidth = dim.width + padding * 2;
  const rawHeight = dim.height + padding * 2;
  const maxRaw = Math.max(rawWidth, rawHeight, 1);
  const safeScale = Math.min(requestedScale, maxDimension / maxRaw);

  const canvasWidth = Math.max(1, Math.round(rawWidth * safeScale));
  const canvasHeight = Math.max(1, Math.round(rawHeight * safeScale));
  const drawWidth = Math.max(1, Math.round(dim.width * safeScale));
  const drawHeight = Math.max(1, Math.round(dim.height * safeScale));
  const drawX = Math.round((canvasWidth - drawWidth) / 2);
  const drawY = Math.round((canvasHeight - drawHeight) / 2);

  return {
    canvasWidth,
    canvasHeight,
    drawX,
    drawY,
    drawWidth,
    drawHeight,
    scale: safeScale,
  };
}

/**
 * 从 Mermaid 源码推断语义化的导出文件名（例如 `mermaid-flowchart.png`）。
 */
export function buildMermaidExportFilename(code: string, prefix = "mermaid"): string {
  const safePrefix =
    prefix
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "mermaid";

  const range = findHeaderLineRange(code);
  if (!range) return `${safePrefix}-diagram.png`;

  const headerLine = code.slice(range.start, range.end).trim();
  const tokenMatch = /^([A-Za-z][A-Za-z0-9_-]*)/.exec(headerLine);
  const diagramKind = tokenMatch
    ? tokenMatch[1].toLowerCase().replace(/[^a-z0-9_-]+/g, "")
    : "diagram";

  return `${safePrefix}-${diagramKind || "diagram"}.png`;
}
