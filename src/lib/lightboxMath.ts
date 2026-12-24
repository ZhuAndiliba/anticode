export const LIGHTBOX_MIN_SCALE = 0.25;
export const LIGHTBOX_MAX_SCALE = 8;
export const LIGHTBOX_ZOOM_IN_FACTOR = 1.25;
export const LIGHTBOX_ZOOM_OUT_FACTOR = 0.8;
export const LIGHTBOX_MAX_EXPORT_DIMENSION = 8192;

export type LightboxContentKind = "image" | "svg";

export interface LightboxSize {
  width: number;
  height: number;
}

export interface LightboxPoint {
  x: number;
  y: number;
}

export interface LightboxView {
  scale: number;
  x: number;
  y: number;
}

export interface LightboxStagePadding {
  x: number;
  top: number;
  bottom: number;
}

export const DEFAULT_LIGHTBOX_STAGE_PADDING: Readonly<LightboxStagePadding> = {
  x: 48,
  top: 64,
  bottom: 92,
};

export interface ScaleBounds {
  minScale?: number;
  maxScale?: number;
}

export interface FitViewOptions extends ScaleBounds {
  padding?: Partial<LightboxStagePadding>;
  /** 适应视口时的最大自动放大倍率（普通图片默认 1，SVG 图表可适度放大如 2） */
  maxFitScale?: number;
}

export interface ExportCanvasSpec {
  canvasWidth: number;
  canvasHeight: number;
  drawX: number;
  drawY: number;
  drawWidth: number;
  drawHeight: number;
  scale: number;
}

function resolveBounds(options?: ScaleBounds): { min: number; max: number } {
  const rawMin = options?.minScale;
  const rawMax = options?.maxScale;
  const min = typeof rawMin === "number" && Number.isFinite(rawMin) && rawMin > 0
    ? rawMin
    : LIGHTBOX_MIN_SCALE;
  const max = typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
    ? rawMax
    : LIGHTBOX_MAX_SCALE;
  return min <= max ? { min, max } : { min: max, max: min };
}

function resolvePadding(padding?: Partial<LightboxStagePadding>): LightboxStagePadding {
  const x = typeof padding?.x === "number" && Number.isFinite(padding.x) && padding.x >= 0
    ? padding.x
    : DEFAULT_LIGHTBOX_STAGE_PADDING.x;
  const top = typeof padding?.top === "number" && Number.isFinite(padding.top) && padding.top >= 0
    ? padding.top
    : DEFAULT_LIGHTBOX_STAGE_PADDING.top;
  const bottom = typeof padding?.bottom === "number" && Number.isFinite(padding.bottom) && padding.bottom >= 0
    ? padding.bottom
    : DEFAULT_LIGHTBOX_STAGE_PADDING.bottom;
  return { x, top, bottom };
}

/**
 * 将缩放倍率夹紧在 [minScale, maxScale] 区间内。
 */
export function clampScale(
  scale: number,
  minScale = LIGHTBOX_MIN_SCALE,
  maxScale = LIGHTBOX_MAX_SCALE,
): number {
  const { min, max } = resolveBounds({ minScale, maxScale });
  if (!Number.isFinite(scale) || scale <= 0) {
    return Math.min(max, Math.max(min, 1));
  }
  return Math.min(max, Math.max(min, scale));
}

/**
 * 计算内容按比例适应视口并居中时的视图状态。
 */
export function computeFitView(
  content: LightboxSize,
  viewport: LightboxSize,
  options?: FitViewOptions,
): LightboxView {
  const { min, max } = resolveBounds(options);
  if (
    !Number.isFinite(content.width)
    || !Number.isFinite(content.height)
    || !Number.isFinite(viewport.width)
    || !Number.isFinite(viewport.height)
    || content.width <= 0
    || content.height <= 0
    || viewport.width <= 0
    || viewport.height <= 0
  ) {
    return { scale: clampScale(1, min, max), x: 0, y: 0 };
  }

  const pad = resolvePadding(options?.padding);
  const availWidth = Math.max(1, viewport.width - pad.x * 2);
  const availHeight = Math.max(1, viewport.height - pad.top - pad.bottom);
  const maxFit = typeof options?.maxFitScale === "number"
    && Number.isFinite(options.maxFitScale)
    && options.maxFitScale > 0
    ? options.maxFitScale
    : 1;

  const rawScale = Math.min(maxFit, availWidth / content.width, availHeight / content.height);
  const scale = clampScale(rawScale, min, max);
  const x = (viewport.width - content.width * scale) / 2;
  const y = pad.top + (availHeight - content.height * scale) / 2;
  return { scale, x, y };
}

/**
 * 计算内容以指定缩放倍率在视口可用区内居中时的视图状态。
 */
export function computeCenteredScaleView(
  content: LightboxSize,
  viewport: LightboxSize,
  targetScale: number,
  options?: ScaleBounds & { padding?: Partial<LightboxStagePadding> },
): LightboxView {
  const { min, max } = resolveBounds(options);
  const scale = clampScale(targetScale, min, max);
  if (
    !Number.isFinite(content.width)
    || !Number.isFinite(content.height)
    || !Number.isFinite(viewport.width)
    || !Number.isFinite(viewport.height)
    || content.width <= 0
    || content.height <= 0
    || viewport.width <= 0
    || viewport.height <= 0
  ) {
    return { scale, x: 0, y: 0 };
  }
  const pad = resolvePadding(options?.padding);
  const availHeight = Math.max(1, viewport.height - pad.top - pad.bottom);
  const x = (viewport.width - content.width * scale) / 2;
  const y = pad.top + (availHeight - content.height * scale) / 2;
  return { scale, x, y };
}

/**
 * 围绕指定锚点（如鼠标光标或舞台中心）缩放到目标倍率，保持锚点对应的内容坐标不变。
 */
export function zoomViewAtPoint(
  view: LightboxView,
  targetScale: number,
  anchor: LightboxPoint,
  options?: ScaleBounds,
): LightboxView {
  const { min, max } = resolveBounds(options);
  const nextScale = clampScale(targetScale, min, max);
  if (!Number.isFinite(view.scale) || view.scale <= 0) {
    return { scale: nextScale, x: view.x, y: view.y };
  }
  if (nextScale === view.scale) {
    return view;
  }
  const ratio = nextScale / view.scale;
  return {
    scale: nextScale,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  };
}

/**
 * 根据滚轮事件 deltaY 与 deltaMode 计算平滑缩放倍率因子。
 */
export function computeWheelZoomFactor(
  deltaY: number,
  deltaMode = 0,
  sensitivity = 0.0028,
): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? 240 : 1;
  const normalized = Math.max(-240, Math.min(240, deltaY * unit));
  const safeSensitivity = Number.isFinite(sensitivity) && sensitivity > 0 ? sensitivity : 0.0028;
  return Math.exp(-normalized * safeSensitivity);
}

/**
 * 计算双击舞台时的目标缩放倍率：
 * - 大图被缩小适应视口（fitScale < 1）时，在适应视口与 1x 间切换；
 * - 常规图/小图在 1x 与 2x 间切换，任意其他倍率下双击回到 1x。
 */
export function computeDoubleClickTargetScale(
  currentScale: number,
  fitScale: number,
  options?: ScaleBounds & { tolerance?: number },
): { mode: "fit" | "actual" | "zoom2x"; scale: number } {
  const { min, max } = resolveBounds(options);
  const tol = typeof options?.tolerance === "number" && options.tolerance > 0 ? options.tolerance : 0.03;
  const safeFit = clampScale(fitScale, min, max);
  const safeCurrent = clampScale(currentScale, min, max);

  if (safeFit < 1 - tol) {
    if (Math.abs(safeCurrent - safeFit) <= tol) {
      return { mode: "actual", scale: clampScale(1, min, max) };
    }
    return { mode: "fit", scale: safeFit };
  }

  if (Math.abs(safeCurrent - 1) <= tol) {
    return { mode: "zoom2x", scale: clampScale(2, min, max) };
  }
  return { mode: "actual", scale: clampScale(1, min, max) };
}

function parseSvgLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith("%")) return null;
  const match = trimmed.match(/^([+-]?\d+(?:\.\d+)?)(px|pt|pc|in|cm|mm)?$/i);
  if (!match) return null;
  const num = Number.parseFloat(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (match[2] ?? "px").toLowerCase();
  const factor = unit === "pt"
    ? 96 / 72
    : unit === "pc"
      ? 16
      : unit === "in"
        ? 96
        : unit === "cm"
          ? 96 / 2.54
          : unit === "mm"
            ? 96 / 25.4
            : 1;
  return num * factor;
}

/**
 * 从 SVG 标记字符串提取固有宽高（优先 viewBox，其次根标签 width/height，最终回落 fallback）。
 */
export function parseSvgDimensions(
  svgMarkup: string,
  fallback: LightboxSize = { width: 800, height: 600 },
): LightboxSize {
  const openTagMatch = String(svgMarkup ?? "").match(/<svg\b([^>]*)>/i);
  if (!openTagMatch) return { ...fallback };
  const attrs = openTagMatch[1];

  const viewBoxMatch = attrs.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
  if (viewBoxMatch) {
    const parts = viewBoxMatch[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }

  const widthMatch = attrs.match(/\bwidth\s*=\s*["']([^"']+)["']/i);
  const heightMatch = attrs.match(/\bheight\s*=\s*["']([^"']+)["']/i);
  const width = parseSvgLength(widthMatch?.[1]);
  const height = parseSvgLength(heightMatch?.[1]);
  if (width && height) {
    return { width, height };
  }

  return { ...fallback };
}

/**
 * 计算导出高分 PNG 时的 Canvas 尺寸与绘制区域，防止超出浏览器/WebView 单边像素上限。
 */
export function computeExportCanvasSpec(
  content: LightboxSize,
  options?: {
    kind?: LightboxContentKind;
    preferredScale?: number;
    padding?: number;
    maxDimension?: number;
  },
): ExportCanvasSpec {
  const kind = options?.kind ?? "image";
  const w = Number.isFinite(content.width) && content.width > 0 ? content.width : 1;
  const h = Number.isFinite(content.height) && content.height > 0 ? content.height : 1;
  const pad = typeof options?.padding === "number" && Number.isFinite(options.padding) && options.padding >= 0
    ? options.padding
    : kind === "svg"
      ? 24
      : 0;
  const preferredScale = typeof options?.preferredScale === "number"
    && Number.isFinite(options.preferredScale)
    && options.preferredScale > 0
    ? options.preferredScale
    : kind === "svg"
      ? 3
      : 1;
  const maxDimension = typeof options?.maxDimension === "number"
    && Number.isFinite(options.maxDimension)
    && options.maxDimension >= 64
    ? options.maxDimension
    : LIGHTBOX_MAX_EXPORT_DIMENSION;

  const totalW = w + pad * 2;
  const totalH = h + pad * 2;
  const maxAllowedScale = maxDimension / Math.max(totalW, totalH);
  const scale = Math.max(0.05, Math.min(preferredScale, maxAllowedScale));

  return {
    canvasWidth: Math.max(1, Math.round(totalW * scale)),
    canvasHeight: Math.max(1, Math.round(totalH * scale)),
    drawX: Math.round(pad * scale),
    drawY: Math.round(pad * scale),
    drawWidth: Math.max(1, Math.round(w * scale)),
    drawHeight: Math.max(1, Math.round(h * scale)),
    scale,
  };
}

const STRIP_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i;

/**
 * 规范化导出文件名：剥离路径与 query/hash、过滤非法字符、去掉旧图片后缀并补齐目标扩展名。
 */
export function normalizeExportFilename(
  rawName?: string | null,
  kind: LightboxContentKind = "image",
  ext = "png",
): string {
  const cleanExt = String(ext || "png").replace(/^\.+/, "").replace(/[^a-z0-9]/gi, "").toLowerCase() || "png";
  const fallbackBase = kind === "svg" ? "diagram" : "image";

  const strippedUrl = String(rawName ?? "")
    .trim()
    .replace(/^file:\/\//i, "")
    .split(/[?#]/)[0]
    .replace(/\\/g, "/");
  const lastSegment = strippedUrl.split("/").filter(Boolean).pop() ?? "";

  const base = lastSegment
    .replace(STRIP_IMAGE_EXT_RE, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .slice(0, 80)
    .trim();

  return `${base || fallbackBase}.${cleanExt}`;
}

/**
 * 将缩放倍率格式化为百分比文案（如 1.25 -> "125%"）。
 */
export function formatZoomPercent(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) return "100%";
  return `${Math.round(scale * 100)}%`;
}
