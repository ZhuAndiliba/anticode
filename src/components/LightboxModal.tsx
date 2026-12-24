import DOMPurify from "dompurify";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Maximize2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-solid";
import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { isCompositionKey } from "../lib/composerKeyboard";
import {
  DEFAULT_LIGHTBOX_STAGE_PADDING,
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  LIGHTBOX_ZOOM_IN_FACTOR,
  LIGHTBOX_ZOOM_OUT_FACTOR,
  computeCenteredScaleView,
  computeDoubleClickTargetScale,
  computeExportCanvasSpec,
  computeFitView,
  computeWheelZoomFactor,
  formatZoomPercent,
  normalizeExportFilename,
  parseSvgDimensions,
  zoomViewAtPoint,
  type LightboxSize,
  type LightboxView,
} from "../lib/lightboxMath";
import {
  captureOverlayTrigger,
  isTopmostModal,
  restoreOverlayFocus,
  trapOverlayTab,
  type FocusTarget,
} from "../lib/overlayFocus";
import { Button, ICON_SIZE, IconButton } from "./ui";
import "./LightboxModal.css";

export type LightboxImageItem = {
  kind: "image";
  src: string;
  alt?: string;
  title?: string;
  filename?: string;
};

export type LightboxSvgItem = {
  kind: "svg";
  svg: string;
  title?: string;
  filename?: string;
  background?: string;
};

export type LightboxItem = LightboxImageItem | LightboxSvgItem;

export type LightboxFeedbackTone = "success" | "warn" | "error";

export type LightboxFeedback = {
  tone: LightboxFeedbackTone;
  message: string;
};

export type LightboxLabels = {
  dialogLabel?: string;
  imageFallbackTitle?: string;
  diagramFallbackTitle?: string;
  zoomOut?: string;
  zoomIn?: string;
  resetZoom?: string;
  fitToWindow?: string;
  actualSize?: string;
  copyImage?: string;
  copied?: string;
  copyUnsupported?: string;
  copyFailed?: string;
  savePng?: string;
  saved?: string;
  saveFailed?: string;
  close?: string;
  previous?: string;
  next?: string;
  imageLoadError?: string;
  svgRenderError?: string;
};

export type LightboxModalProps = {
  /** 单项快捷模式：传入 null/undefined 表示关闭 */
  item?: LightboxItem | null;
  /** 多项画廊模式：配合 index 支持上一张 / 下一张切换 */
  items?: readonly LightboxItem[] | null;
  /** 当前展示索引（搭配 items 使用） */
  index?: number;
  /** 可选显式开关；省略时依据是否存在有效内容自动判断 */
  open?: boolean;
  onClose: () => void;
  /** 多项画廊切换索引时的回调 */
  onIndexChange?: (index: number) => void;
  /** 最小缩放倍率（默认 0.25） */
  minScale?: number;
  /** 最大缩放倍率（默认 8） */
  maxScale?: number;
  /** 可选文案覆盖（内置安全中文兜底） */
  labels?: LightboxLabels;
  /** 复制 / 保存操作状态回调（可选，组件内置反馈胶囊） */
  onFeedback?: (feedback: LightboxFeedback) => void;
};

export const DEFAULT_LIGHTBOX_LABELS: Required<LightboxLabels> = {
  dialogLabel: "媒体预览灯箱",
  imageFallbackTitle: "图片预览",
  diagramFallbackTitle: "图表预览",
  zoomOut: "缩小（-）",
  zoomIn: "放大（+）",
  resetZoom: "重置为 100%",
  fitToWindow: "适应窗口（0）",
  actualSize: "实际大小（1）",
  copyImage: "复制到剪贴板",
  copied: "已复制到剪贴板",
  copyUnsupported: "当前环境不支持直接复制图片，请点击保存 PNG",
  copyFailed: "无法复制图片到剪贴板，请尝试保存 PNG",
  savePng: "保存为 PNG",
  saved: "已开始保存 PNG",
  saveFailed: "无法导出 PNG 图片",
  close: "关闭预览（Esc）",
  previous: "上一张（←）",
  next: "下一张（→）",
  imageLoadError: "无法加载该图片",
  svgRenderError: "无法渲染该图表内容",
};

const SVG_ALLOWED_EXTRA_ATTRS = [
  "xmlns",
  "xmlns:xlink",
  "xml:space",
  "viewBox",
  "preserveAspectRatio",
  "marker-start",
  "marker-mid",
  "marker-end",
  "dominant-baseline",
  "alignment-baseline",
  "text-anchor",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "fill-rule",
  "clip-rule",
  "vector-effect",
  "requiredFeatures",
  "requiredExtensions",
];

const SVG_FORBID_TAGS = [
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "form",
  "input",
  "textarea",
  "select",
  "button",
  "audio",
  "video",
  "link",
  "meta",
  "base",
];

const DRAG_THRESHOLD_PX = 3;
const FEEDBACK_DURATION_MS = 2400;
const COPIED_DURATION_MS = 1800;

/**
 * 使用 DOMPurify 安全消毒 SVG（保留 Mermaid 的 foreignObject 与内联 style，阻断脚本与事件处理器）。
 */
export function sanitizeLightboxSvg(rawSvg: string): string {
  const input = String(rawSvg ?? "").trim();
  if (!input) return "";
  return DOMPurify.sanitize(input, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ["foreignObject", "style"],
    ADD_ATTR: SVG_ALLOWED_EXTRA_ATTRS,
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORCE_BODY: true,
    FORBID_TAGS: SVG_FORBID_TAGS,
  });
}

function resolveDefaultSvgBackground(): string {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return "#ffffff";
  }
  const computed = window.getComputedStyle(document.documentElement);
  const surface = computed.getPropertyValue("--bg-surface").trim();
  if (surface) return surface;
  const canvas = computed.getPropertyValue("--bg-canvas").trim();
  return canvas || "#ffffff";
}

function loadHtmlImage(src: string, useCors: boolean): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (useCors) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image-load-failed"));
    img.src = src;
  });
}

async function loadImageForExport(src: string): Promise<HTMLImageElement> {
  const isLocalScheme = /^(?:data:|blob:)/i.test(src);
  if (isLocalScheme) {
    return loadHtmlImage(src, false);
  }
  try {
    return await loadHtmlImage(src, true);
  } catch {
    return loadHtmlImage(src, false);
  }
}

function prepareSvgExportDataUrl(
  rawSvg: string,
  measuredSize?: LightboxSize | null,
): { dataUrl: string; size: LightboxSize } {
  const cleanSvg = sanitizeLightboxSvg(rawSvg);
  const fallbackSize = measuredSize && measuredSize.width > 0 && measuredSize.height > 0
    ? measuredSize
    : parseSvgDimensions(cleanSvg);

  const doc = new DOMParser().parseFromString(cleanSvg, "image/svg+xml");
  const parserError = doc.querySelector("parsererror");
  let svgEl: Element | null = !parserError && doc.documentElement?.tagName.toLowerCase() === "svg"
    ? doc.documentElement
    : null;

  if (!svgEl) {
    const htmlDoc = new DOMParser().parseFromString(cleanSvg, "text/html");
    svgEl = htmlDoc.body.querySelector("svg");
  }
  if (!svgEl) {
    throw new Error("svg-not-found");
  }

  const parsedDims = parseSvgDimensions(cleanSvg, fallbackSize);
  const width = measuredSize && measuredSize.width > 0 ? measuredSize.width : parsedDims.width;
  const height = measuredSize && measuredSize.height > 0 ? measuredSize.height : parsedDims.height;

  svgEl.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  svgEl.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
  svgEl.setAttribute("width", String(width));
  svgEl.setAttribute("height", String(height));
  if (!svgEl.getAttribute("viewBox")) {
    svgEl.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  svgEl.removeAttribute("style");

  // XML 模式下 foreignObject 内的 HTML 子元素必须显式具备 XHTML 命名空间，否则转为图片时文本会丢失。
  for (const fo of Array.from(svgEl.querySelectorAll("foreignObject"))) {
    for (const child of Array.from(fo.children)) {
      if (!child.getAttribute("xmlns")) {
        child.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
      }
    }
  }

  const serialized = new XMLSerializer().serializeToString(svgEl);
  return {
    dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`,
    size: { width, height },
  };
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error("canvas-blob-empty"));
        }
      }, "image/png");
    } catch (error) {
      reject(error);
    }
  });
}

/**
 * 将灯箱图片或 SVG 渲染至高分 Canvas 并编码为 PNG Blob。
 */
export async function renderLightboxItemToPngBlob(
  item: LightboxItem,
  measuredSize?: LightboxSize | null,
): Promise<Blob> {
  let img: HTMLImageElement;
  let contentSize: LightboxSize;
  let fillBackground: string | undefined;

  if (item.kind === "image") {
    img = await loadImageForExport(item.src);
    contentSize = {
      width: img.naturalWidth || measuredSize?.width || 1,
      height: img.naturalHeight || measuredSize?.height || 1,
    };
  } else {
    const prepared = prepareSvgExportDataUrl(item.svg, measuredSize);
    img = await loadHtmlImage(prepared.dataUrl, false);
    contentSize = prepared.size;
    fillBackground = item.background || resolveDefaultSvgBackground();
  }

  const spec = computeExportCanvasSpec(contentSize, { kind: item.kind });
  const canvas = document.createElement("canvas");
  canvas.width = spec.canvasWidth;
  canvas.height = spec.canvasHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("canvas-2d-unavailable");
  }

  if (fillBackground) {
    ctx.fillStyle = fillBackground;
    ctx.fillRect(0, 0, spec.canvasWidth, spec.canvasHeight);
  }
  ctx.drawImage(img, spec.drawX, spec.drawY, spec.drawWidth, spec.drawHeight);
  return canvasToPngBlob(canvas);
}

export type CopyLightboxResult = "copied" | "unsupported" | "failed";

/**
 * 将灯箱内容转换为 PNG 并写入系统剪贴板（兼容 Safari/Tauri WKWebView 手势要求与降级处理）。
 */
export async function copyLightboxItemAsPng(
  item: LightboxItem,
  measuredSize?: LightboxSize | null,
): Promise<CopyLightboxResult> {
  if (
    typeof navigator === "undefined"
    || typeof navigator.clipboard?.write !== "function"
    || typeof ClipboardItem === "undefined"
  ) {
    return "unsupported";
  }

  const blobPromise = renderLightboxItemToPngBlob(item, measuredSize);
  try {
    // 优先向 ClipboardItem 传 Promise，满足 Safari / WKWebView 同步用户手势要求。
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise })]);
    return "copied";
  } catch {
    try {
      const blob = await blobPromise;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return "copied";
    } catch {
      return "failed";
    }
  }
}

/**
 * 将灯箱图片或 SVG 导出为高分 PNG 并触发下载（兼容 Tauri WebView）。
 */
export async function saveLightboxItemAsPng(
  item: LightboxItem,
  measuredSize?: LightboxSize | null,
): Promise<boolean> {
  const blob = await renderLightboxItemToPngBlob(item, measuredSize);
  const rawName = item.filename || item.title || (item.kind === "image" ? item.alt : undefined);
  const filename = normalizeExportFilename(rawName, item.kind, "png");
  const objectUrl = URL.createObjectURL(blob);

  try {
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.rel = "noopener";
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
    return true;
  } catch {
    URL.revokeObjectURL(objectUrl);
    return false;
  }
}

function measureSvgElement(el: SVGSVGElement, fallbackMarkup: string): LightboxSize {
  const vb = el.viewBox?.baseVal;
  if (vb && vb.width > 0 && vb.height > 0) {
    return { width: vb.width, height: vb.height };
  }
  const rect = el.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    return { width: rect.width, height: rect.height };
  }
  return parseSvgDimensions(fallbackMarkup);
}

export function LightboxModal(props: LightboxModalProps): JSX.Element {
  const labels = createMemo(() => ({
    ...DEFAULT_LIGHTBOX_LABELS,
    ...props.labels,
  }));

  const normalizedItems = createMemo<readonly LightboxItem[]>(() => {
    if (props.items && props.items.length > 0) return props.items;
    return props.item ? [props.item] : [];
  });

  const [localIndex, setLocalIndex] = createSignal(props.index ?? 0);

  createEffect(() => {
    if (typeof props.index === "number" && Number.isFinite(props.index)) {
      setLocalIndex(props.index);
    }
  });

  const safeIndex = createMemo(() => {
    const list = normalizedItems();
    if (list.length === 0) return 0;
    const raw = localIndex();
    return Math.max(0, Math.min(list.length - 1, Math.trunc(raw)));
  });

  const activeItem = createMemo<LightboxItem | null>(() => {
    const list = normalizedItems();
    if (list.length === 0) return null;
    return list[safeIndex()] ?? null;
  });

  const isOpen = createMemo(() => {
    if (props.open === false) return false;
    return activeItem() !== null;
  });

  const hasMultiple = createMemo(() => normalizedItems().length > 1);
  const minScale = () => props.minScale ?? LIGHTBOX_MIN_SCALE;
  const maxScale = () => props.maxScale ?? LIGHTBOX_MAX_SCALE;

  const [stageEl, setStageEl] = createSignal<HTMLDivElement | null>(null);
  const [contentSize, setContentSize] = createSignal<LightboxSize | null>(null);
  const [exportSize, setExportSize] = createSignal<LightboxSize | null>(null);
  const [view, setView] = createSignal<LightboxView>({ scale: 1, x: 0, y: 0 });
  const [fitted, setFitted] = createSignal(true);
  const [dragging, setDragging] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  const [busyAction, setBusyAction] = createSignal<"copy" | "save" | null>(null);
  const [feedback, setFeedback] = createSignal<LightboxFeedback | null>(null);

  const activeItemKey = createMemo(() => {
    const item = activeItem();
    if (!item) return "";
    return item.kind === "image" ? `img:${item.src}` : `svg:${item.svg}`;
  });

  let dialogRef: HTMLDivElement | undefined;
  let closeBtnRef: HTMLButtonElement | undefined;
  let savedTrigger: FocusTarget | null = null;
  let disposed = false;
  let cancelActiveDrag: (() => void) | null = null;
  let feedbackTimer: number | undefined;
  let copiedTimer: number | undefined;

  const clearTimers = () => {
    if (feedbackTimer !== undefined) {
      window.clearTimeout(feedbackTimer);
      feedbackTimer = undefined;
    }
    if (copiedTimer !== undefined) {
      window.clearTimeout(copiedTimer);
      copiedTimer = undefined;
    }
  };

  onCleanup(() => {
    disposed = true;
    cancelActiveDrag?.();
    cancelActiveDrag = null;
    clearTimers();
  });

  const emitFeedback = (next: LightboxFeedback) => {
    if (disposed) return;
    setFeedback(next);
    props.onFeedback?.(next);
    if (feedbackTimer !== undefined) window.clearTimeout(feedbackTimer);
    feedbackTimer = window.setTimeout(() => {
      feedbackTimer = undefined;
      setFeedback(null);
    }, FEEDBACK_DURATION_MS);
  };

  const getViewportSize = (): LightboxSize | null => {
    const el = stageEl();
    if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return null;
    return { width: el.clientWidth, height: el.clientHeight };
  };

  const computeCurrentFitView = (size: LightboxSize, item: LightboxItem): LightboxView => {
    const vp = getViewportSize();
    if (!vp) return { scale: 1, x: 0, y: 0 };
    return computeFitView(size, vp, {
      padding: DEFAULT_LIGHTBOX_STAGE_PADDING,
      minScale: minScale(),
      maxScale: maxScale(),
      maxFitScale: item.kind === "svg" ? 2 : 1,
    });
  };

  const fitToWindow = () => {
    const size = contentSize();
    const item = activeItem();
    if (!size || !item) return;
    setView(computeCurrentFitView(size, item));
    setFitted(true);
  };

  const resetToActualSize = () => {
    const size = contentSize();
    const vp = getViewportSize();
    if (!size || !vp) return;
    setView(
      computeCenteredScaleView(size, vp, 1, {
        padding: DEFAULT_LIGHTBOX_STAGE_PADDING,
        minScale: minScale(),
        maxScale: maxScale(),
      }),
    );
    setFitted(false);
  };

  const zoomByFactor = (factor: number, anchor?: { x: number; y: number }) => {
    const el = stageEl();
    if (!el) return;
    const current = view();
    const point = anchor ?? { x: el.clientWidth / 2, y: el.clientHeight / 2 };
    const next = zoomViewAtPoint(current, current.scale * factor, point, {
      minScale: minScale(),
      maxScale: maxScale(),
    });
    if (next !== current) {
      setView(next);
      setFitted(false);
    }
  };

  const goToIndex = (nextIdx: number) => {
    const list = normalizedItems();
    if (list.length <= 1) return;
    const clamped = Math.max(0, Math.min(list.length - 1, nextIdx));
    if (clamped === safeIndex()) return;
    setLocalIndex(clamped);
    props.onIndexChange?.(clamped);
  };

  const itemTitle = createMemo(() => {
    const item = activeItem();
    if (!item) return labels().dialogLabel;
    if (item.title?.trim()) return item.title.trim();
    if (item.filename?.trim()) return item.filename.trim();
    if (item.kind === "image" && item.alt?.trim()) return item.alt.trim();
    return item.kind === "svg" ? labels().diagramFallbackTitle : labels().imageFallbackTitle;
  });

  const sanitizedSvg = createMemo(() => {
    const item = activeItem();
    if (!item || item.kind !== "svg") return "";
    return sanitizeLightboxSvg(item.svg);
  });

  // 切换内容或关闭时重置测量与错误状态（仅跟踪内容键与开关，避免父组件内联对象引用抖动误重置缩放）
  createEffect(() => {
    const open = isOpen();
    const key = activeItemKey();
    void key;

    cancelActiveDrag?.();
    cancelActiveDrag = null;
    setDragging(false);
    setContentSize(null);
    setExportSize(null);
    setLoadError(null);
    setFitted(true);

    if (!open) {
      clearTimers();
      setCopied(false);
      setFeedback(null);
      setBusyAction(null);
    }
  });

  // 测量完成后自动适应视口
  createEffect(() => {
    const size = contentSize();
    const item = activeItem();
    const el = stageEl();
    if (!size || !item || !el) return;
    if (!untrack(fitted)) return;
    setView(computeCurrentFitView(size, item));
  });

  // 窗口缩放时，若处于适应视口模式则保持居中贴合
  createEffect(() => {
    if (!isOpen()) return;
    const handleResize = () => {
      if (!fitted()) return;
      const size = contentSize();
      const item = activeItem();
      if (!size || !item) return;
      setView(computeCurrentFitView(size, item));
    };
    window.addEventListener("resize", handleResize);
    onCleanup(() => window.removeEventListener("resize", handleResize));
  });

  // 滚轮缩放（围绕光标位置平滑缩放，passive: false 阻止底层页面滚动）
  createEffect(() => {
    const el = stageEl();
    if (!el || !isOpen()) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (loadError() || !contentSize()) return;
      const rect = el.getBoundingClientRect();
      const sensitivity = event.ctrlKey || event.metaKey ? 0.01 : 0.0028;
      const factor = computeWheelZoomFactor(event.deltaY, event.deltaMode, sensitivity);
      if (factor === 1) return;
      zoomByFactor(factor, {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      });
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    onCleanup(() => el.removeEventListener("wheel", handleWheel));
  });

  const handleCopy = async () => {
    const item = activeItem();
    if (!item || busyAction() || loadError()) return;
    setBusyAction("copy");
    try {
      const result = await copyLightboxItemAsPng(item, exportSize() ?? contentSize());
      if (disposed || !isOpen()) return;
      if (result === "copied") {
        setCopied(true);
        if (copiedTimer !== undefined) window.clearTimeout(copiedTimer);
        copiedTimer = window.setTimeout(() => {
          copiedTimer = undefined;
          setCopied(false);
        }, COPIED_DURATION_MS);
        emitFeedback({ tone: "success", message: labels().copied });
      } else if (result === "unsupported") {
        emitFeedback({ tone: "warn", message: labels().copyUnsupported });
      } else {
        emitFeedback({ tone: "error", message: labels().copyFailed });
      }
    } catch {
      if (!disposed && isOpen()) {
        emitFeedback({ tone: "error", message: labels().copyFailed });
      }
    } finally {
      if (!disposed) setBusyAction(null);
    }
  };

  const handleSave = async () => {
    const item = activeItem();
    if (!item || busyAction() || loadError()) return;
    setBusyAction("save");
    try {
      const ok = await saveLightboxItemAsPng(item, exportSize() ?? contentSize());
      if (disposed || !isOpen()) return;
      if (ok) {
        emitFeedback({ tone: "success", message: labels().saved });
      } else {
        emitFeedback({ tone: "error", message: labels().saveFailed });
      }
    } catch {
      if (!disposed && isOpen()) {
        emitFeedback({ tone: "error", message: labels().saveFailed });
      }
    } finally {
      if (!disposed) setBusyAction(null);
    }
  };

  // 焦点捕获、Tab 陷阱、顶层 Esc / 快捷键、关闭后微任务安全归还焦点
  createEffect(() => {
    if (!isOpen()) return;
    savedTrigger = captureOverlayTrigger(savedTrigger, dialogRef);
    queueMicrotask(() => {
      if (disposed || !isOpen() || !dialogRef || !isTopmostModal(dialogRef)) return;
      restoreOverlayFocus(closeBtnRef ?? dialogRef);
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented
        || isCompositionKey(event)
        || !dialogRef
        || !isTopmostModal(dialogRef)
      ) {
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        props.onClose();
        return;
      }

      if (event.key === "Tab") {
        trapOverlayTab(event, dialogRef);
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
        if (!window.getSelection()?.toString()) {
          event.preventDefault();
          void handleCopy();
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomByFactor(LIGHTBOX_ZOOM_IN_FACTOR);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomByFactor(LIGHTBOX_ZOOM_OUT_FACTOR);
      } else if (event.key === "0") {
        event.preventDefault();
        fitToWindow();
      } else if (event.key === "1") {
        event.preventDefault();
        resetToActualSize();
      } else if (event.key === "ArrowLeft" && hasMultiple()) {
        event.preventDefault();
        goToIndex(safeIndex() - 1);
      } else if (event.key === "ArrowRight" && hasMultiple()) {
        event.preventDefault();
        goToIndex(safeIndex() + 1);
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("keydown", handleKeyDown, true);
      queueMicrotask(() => {
        if (disposed || !isOpen()) {
          const trigger = savedTrigger;
          savedTrigger = null;
          const active = document.activeElement;
          if (!active || active === document.body || !active.isConnected || dialogRef?.contains(active)) {
            restoreOverlayFocus(trigger);
          }
        }
      });
    });
  });

  // 指针拖拽平移（window 捕获阶段 + pointercapture + buttons===0 兜底，彻底防止粘手）
  const handleStagePointerDown: JSX.EventHandler<HTMLDivElement, PointerEvent> = (event) => {
    if (event.button !== 0) return;
    const stage = event.currentTarget;
    cancelActiveDrag?.();

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const startView = view();
    const startedOnBackdrop = event.target === stage;
    let moved = false;
    let finished = false;

    try {
      stage.setPointerCapture(pointerId);
    } catch {
      // 部分环境下不支持 pointer capture，window 捕获监听器兜底。
    }

    const cleanup = () => {
      if (finished) return;
      finished = true;
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      window.removeEventListener("blur", onWindowBlur);
      stage.removeEventListener("lostpointercapture", onLostCapture);
      try {
        if (stage.hasPointerCapture?.(pointerId)) {
          stage.releasePointerCapture(pointerId);
        }
      } catch {
        // 指针捕获可能已释放。
      }
      setDragging(false);
      if (cancelActiveDrag === cleanup) {
        cancelActiveDrag = null;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (ev.buttons === 0) {
        cleanup();
        return;
      }
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        moved = true;
        setDragging(true);
        setFitted(false);
      }
      setView((prev) => ({
        ...prev,
        x: startView.x + dx,
        y: startView.y + dy,
      }));
    };

    const onPointerUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const shouldClose = !moved && startedOnBackdrop && ev.target === stage;
      cleanup();
      if (shouldClose) {
        props.onClose();
      }
    };

    const onPointerCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cleanup();
    };

    const onWindowBlur = () => {
      cleanup();
    };

    const onLostCapture = (ev: Event) => {
      const pe = ev as PointerEvent;
      if (typeof pe.pointerId === "number" && pe.pointerId !== pointerId) return;
      cleanup();
    };

    cancelActiveDrag = cleanup;
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    window.addEventListener("blur", onWindowBlur);
    stage.addEventListener("lostpointercapture", onLostCapture);
  };

  // 双击在适应视口 / 1x / 2x 间围绕光标智能切换
  const handleStageDoubleClick: JSX.EventHandler<HTMLDivElement, MouseEvent> = (event) => {
    const stage = stageEl();
    const size = contentSize();
    const item = activeItem();
    if (!stage || !size || !item || loadError()) return;

    const fit = computeCurrentFitView(size, item);
    const current = view();
    const decision = computeDoubleClickTargetScale(current.scale, fit.scale, {
      minScale: minScale(),
      maxScale: maxScale(),
    });

    if (decision.mode === "fit") {
      setView(fit);
      setFitted(true);
      return;
    }

    const rect = stage.getBoundingClientRect();
    const anchor = {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
    setView(
      zoomViewAtPoint(current, decision.scale, anchor, {
        minScale: minScale(),
        maxScale: maxScale(),
      }),
    );
    setFitted(false);
  };

  const canExport = () => Boolean(activeItem() && contentSize() && !loadError());

  return (
    <Show when={isOpen()}>
      <Portal>
        <div
          ref={(el) => {
            dialogRef = el;
          }}
          class="ag-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={itemTitle()}
          tabIndex={-1}
        >
          <div
            ref={(el) => {
              setStageEl(el);
            }}
            class="ag-lightbox-stage"
            classList={{ "is-dragging": dragging() }}
            onPointerDown={handleStagePointerDown}
            onDblClick={handleStageDoubleClick}
          >
            <Show
              when={!loadError()}
              fallback={
                <div class="ag-lightbox-state" role="alert" onPointerDown={(e) => e.stopPropagation()}>
                  <AlertCircle size={ICON_SIZE.md} />
                  <span>{loadError()}</span>
                </div>
              }
            >
              <Show when={activeItemKey()} keyed>
                {(_key) => {
                  const currentItem = untrack(activeItem);
                  if (!currentItem) return null;
                  return (
                    <div
                      class="ag-lightbox-content"
                      classList={{ "is-measuring": contentSize() === null }}
                      style={{
                        transform: `translate3d(${view().x}px, ${view().y}px, 0) scale(${view().scale})`,
                      }}
                    >
                      <Show
                        when={currentItem.kind === "image"}
                        fallback={
                          <LightboxSvgCanvas
                            svg={sanitizedSvg()}
                            background={activeItem()?.kind === "svg" ? (activeItem() as LightboxSvgItem).background : undefined}
                            onSize={(stageSize, svgNativeSize) => {
                              setLoadError(null);
                              setContentSize(stageSize);
                              setExportSize(svgNativeSize);
                            }}
                            onError={() => {
                              setLoadError(labels().svgRenderError);
                            }}
                          />
                        }
                      >
                        <LightboxImageCanvas
                          src={(currentItem as LightboxImageItem).src}
                          alt={(currentItem as LightboxImageItem).alt ?? itemTitle()}
                          onSize={(size) => {
                            setLoadError(null);
                            setContentSize(size);
                            setExportSize(size);
                          }}
                          onError={() => {
                            setLoadError(labels().imageLoadError);
                          }}
                        />
                      </Show>
                    </div>
                  );
                }}
              </Show>
            </Show>
          </div>

          <div class="ag-lightbox-topbar" onPointerDown={(e) => e.stopPropagation()}>
            <span class="ag-lightbox-title" title={itemTitle()}>
              {itemTitle()}
            </span>
            <Show when={hasMultiple()}>
              <span class="ag-lightbox-count">
                {safeIndex() + 1} / {normalizedItems().length}
              </span>
            </Show>
          </div>

          <Show when={feedback()}>
            {(notice) => (
              <div
                class={`ag-lightbox-feedback ag-lightbox-feedback--${notice().tone}`}
                role="status"
                aria-live="polite"
              >
                <span>{notice().message}</span>
              </div>
            )}
          </Show>

          <Show when={hasMultiple()}>
            <IconButton
              size="lg"
              variant="ghost"
              class="ag-lightbox-nav ag-lightbox-nav--prev"
              label={labels().previous}
              disabled={safeIndex() <= 0}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => goToIndex(safeIndex() - 1)}
            >
              <ChevronLeft size={ICON_SIZE.lg} />
            </IconButton>
            <IconButton
              size="lg"
              variant="ghost"
              class="ag-lightbox-nav ag-lightbox-nav--next"
              label={labels().next}
              disabled={safeIndex() >= normalizedItems().length - 1}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => goToIndex(safeIndex() + 1)}
            >
              <ChevronRight size={ICON_SIZE.lg} />
            </IconButton>
          </Show>

          <div
            class="ag-lightbox-toolbar"
            role="toolbar"
            aria-label={labels().dialogLabel}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <IconButton
              size="md"
              variant="ghost"
              label={labels().zoomOut}
              disabled={!canExport() || view().scale <= minScale() + 0.001}
              onClick={() => zoomByFactor(LIGHTBOX_ZOOM_OUT_FACTOR)}
            >
              <ZoomOut size={ICON_SIZE.md} />
            </IconButton>

            <Button
              size="sm"
              variant="ghost"
              class="ag-lightbox-zoom-btn"
              title={labels().resetZoom}
              aria-label={labels().resetZoom}
              disabled={!canExport()}
              onClick={resetToActualSize}
            >
              {formatZoomPercent(view().scale)}
            </Button>

            <IconButton
              size="md"
              variant="ghost"
              label={labels().zoomIn}
              disabled={!canExport() || view().scale >= maxScale() - 0.001}
              onClick={() => zoomByFactor(LIGHTBOX_ZOOM_IN_FACTOR)}
            >
              <ZoomIn size={ICON_SIZE.md} />
            </IconButton>

            <IconButton
              size="md"
              variant="ghost"
              label={labels().fitToWindow}
              disabled={!canExport()}
              onClick={fitToWindow}
            >
              <Maximize2 size={ICON_SIZE.sm} />
            </IconButton>

            <span class="ag-lightbox-sep" aria-hidden="true" />

            <IconButton
              size="md"
              variant="ghost"
              label={copied() ? labels().copied : labels().copyImage}
              disabled={!canExport() || busyAction() !== null}
              onClick={() => void handleCopy()}
            >
              <Show when={copied()} fallback={<Copy size={ICON_SIZE.sm} />}>
                <Check size={ICON_SIZE.sm} class="ag-lightbox-copied-icon" />
              </Show>
            </IconButton>

            <IconButton
              size="md"
              variant="ghost"
              label={labels().savePng}
              disabled={!canExport() || busyAction() !== null}
              onClick={() => void handleSave()}
            >
              <Download size={ICON_SIZE.sm} />
            </IconButton>

            <span class="ag-lightbox-sep" aria-hidden="true" />

            <IconButton
              ref={(el) => {
                closeBtnRef = el;
              }}
              size="md"
              variant="ghost"
              label={labels().close}
              onClick={() => props.onClose()}
            >
              <X size={ICON_SIZE.md} />
            </IconButton>
          </div>
        </div>
      </Portal>
    </Show>
  );
}

function LightboxImageCanvas(props: {
  src: string;
  alt: string;
  onSize: (size: LightboxSize) => void;
  onError: () => void;
}): JSX.Element {
  let imgRef: HTMLImageElement | undefined;
  let reported = false;

  const reportLoaded = (img: HTMLImageElement) => {
    if (reported) return;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      reported = true;
      props.onSize({ width: img.naturalWidth, height: img.naturalHeight });
    }
  };

  createEffect(() => {
    const src = props.src;
    void src;
    reported = false;
    queueMicrotask(() => {
      if (imgRef && imgRef.complete && imgRef.naturalWidth > 0) {
        reportLoaded(imgRef);
      }
    });
  });

  return (
    <img
      ref={(el) => {
        imgRef = el;
      }}
      class="ag-lightbox-image"
      src={props.src}
      alt={props.alt}
      draggable={false}
      onLoad={(e) => reportLoaded(e.currentTarget)}
      onError={() => props.onError()}
    />
  );
}

function LightboxSvgCanvas(props: {
  svg: string;
  background?: string;
  onSize: (stageSize: LightboxSize, svgNativeSize: LightboxSize) => void;
  onError: () => void;
}): JSX.Element {
  let frameRef: HTMLDivElement | undefined;
  let hostRef: HTMLDivElement | undefined;

  createEffect(() => {
    const markup = props.svg;
    if (!markup) {
      props.onError();
      return;
    }
    const host = hostRef;
    const frame = frameRef;
    if (!host) return;
    queueMicrotask(() => {
      if (!host.isConnected) return;
      const svgEl = host.querySelector("svg");
      if (!svgEl) {
        props.onError();
        return;
      }
      const measured = measureSvgElement(svgEl, markup);
      svgEl.setAttribute("width", String(measured.width));
      svgEl.setAttribute("height", String(measured.height));
      svgEl.style.maxWidth = "none";

      const stageSize: LightboxSize = frame && frame.offsetWidth > 0 && frame.offsetHeight > 0
        ? { width: frame.offsetWidth, height: frame.offsetHeight }
        : measured;
      props.onSize(stageSize, measured);
    });
  });

  return (
    <div
      ref={(el) => {
        frameRef = el;
      }}
      class="ag-lightbox-svg-frame"
      style={props.background ? { background: props.background } : undefined}
    >
      <div
        ref={(el) => {
          hostRef = el;
        }}
        class="ag-lightbox-svg-host"
        innerHTML={props.svg}
      />
    </div>
  );
}
