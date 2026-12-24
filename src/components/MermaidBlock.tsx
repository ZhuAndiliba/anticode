import DOMPurify from "dompurify";
import { Check, Code2, Copy, Download, Eye, Loader2, Maximize2 } from "lucide-solid";
import {
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import { copyText } from "../lib/clipboard";
import {
  MERMAID_DEFAULT_CACHE_CAPACITY,
  MERMAID_STREAM_QUIET_MS,
  buildMermaidCacheKey,
  buildMermaidExportFilename,
  buildMermaidPaletteSignature,
  buildMermaidThemeVariables,
  checkMermaidGuard,
  computePngExportGeometry,
  createMermaidLruCache,
  normalizeCssColorToRgb,
  parseSvgDimensions,
  prepareSvgForExport,
  rewriteFlowchartToHorizontal,
  shouldPreferHorizontalLayout,
  shouldTryHorizontalLayout,
  type MermaidThemePalette,
} from "../lib/mermaidUtils";
import { resolvedTheme, subscribeThemeChanges, type ResolvedTheme } from "../theme";
import { Button, ICON_SIZE, IconButton } from "./ui";
import "./MermaidBlock.css";

export type MermaidLightboxPayload = {
  kind: "svg";
  svg: string;
  title?: string;
  filename?: string;
  background?: string;
};

export type MermaidFallbackReason = "too-large" | "parse-error" | "source";

export type MermaidFallbackMeta = {
  reason: MermaidFallbackReason;
  canViewDiagram: boolean;
  onViewDiagram: () => void;
};

export type MermaidBlockLabels = {
  rendering?: string;
  diagramLabel?: string;
  viewSource?: string;
  viewDiagram?: string;
  copySource?: string;
  copied?: string;
  expand?: string;
  exportPng?: string;
  exportingPng?: string;
  exportFailed?: string;
  fallbackTooLarge?: string;
  fallbackParseError?: string;
};

export type MermaidBlockProps = {
  code: string;
  streaming?: boolean;
  fenceOpen?: boolean;
  title?: string;
  class?: string;
  labels?: MermaidBlockLabels;
  renderFallbackCode?: (code: string, meta?: MermaidFallbackMeta) => JSX.Element;
  onOpenLightbox?: (payload: MermaidLightboxPayload) => void;
  onCopySource?: (code: string) => void;
  onExportError?: (error: unknown) => void;
};

export const DEFAULT_MERMAID_BLOCK_LABELS: Required<MermaidBlockLabels> = {
  rendering: "正在绘制图表…",
  diagramLabel: "Mermaid 图表",
  viewSource: "查看源码",
  viewDiagram: "查看图表",
  copySource: "复制源码",
  copied: "已复制",
  expand: "放大预览",
  exportPng: "导出 PNG",
  exportingPng: "正在导出…",
  exportFailed: "导出失败",
  fallbackTooLarge: "图表过大，已回退为源码",
  fallbackParseError: "语法解析失败，已回退为源码",
};

type RenderedScene = {
  svg: string;
  width: number;
  height: number;
};

type CachedDrawResult = {
  scene: RenderedScene | null;
};

const LIGHT_FALLBACK_PALETTE: MermaidThemePalette = {
  resolved: "light",
  bgCanvas: "rgb(255, 255, 255)",
  bgSurface: "rgb(255, 255, 255)",
  bgSubtle: "rgb(244, 244, 245)",
  textPrimary: "rgb(24, 24, 27)",
  textSecondary: "rgb(82, 82, 91)",
  borderDefault: "rgb(228, 228, 231)",
  accent: "rgb(69, 96, 245)",
  fontSans: "Inter, sans-serif",
};

const DARK_FALLBACK_PALETTE: MermaidThemePalette = {
  resolved: "dark",
  bgCanvas: "rgb(20, 20, 22)",
  bgSurface: "rgb(24, 24, 27)",
  bgSubtle: "rgb(31, 31, 35)",
  textPrimary: "rgb(244, 244, 245)",
  textSecondary: "rgb(200, 200, 208)",
  borderDefault: "rgb(46, 46, 51)",
  accent: "rgb(107, 131, 255)",
  fontSans: "Inter, sans-serif",
};

const sceneCache = createMermaidLruCache<CachedDrawResult>(MERMAID_DEFAULT_CACHE_CAPACITY);
let renderCounter = 0;
let renderQueue: Promise<unknown> = Promise.resolve();

function resolveCssColor(
  rootStyle: CSSStyleDeclaration,
  probe: HTMLSpanElement | null,
  varName: string,
  fallback: string,
): string {
  const raw = rootStyle.getPropertyValue(varName).trim();
  if (!raw) return fallback;

  // 借助探针元素将 color-mix() / 嵌套 var() / oklab 等解析为浏览器标准 rgb()
  if (probe) {
    probe.style.color = "";
    probe.style.color = `var(${varName})`;
    const computed = window.getComputedStyle(probe).color;
    const normalized = normalizeCssColorToRgb(computed, "");
    if (normalized) return normalized;
  }

  return normalizeCssColorToRgb(raw, fallback);
}

function readDocumentMermaidPalette(resolved: ResolvedTheme): MermaidThemePalette {
  const fallback = resolved === "dark" ? DARK_FALLBACK_PALETTE : LIGHT_FALLBACK_PALETTE;
  if (typeof window === "undefined" || typeof document === "undefined") {
    return fallback;
  }

  const root = document.documentElement;
  const rootStyle = window.getComputedStyle(root);
  let probe: HTMLSpanElement | null = null;
  if (document.body) {
    probe = document.createElement("span");
    probe.style.position = "fixed";
    probe.style.visibility = "hidden";
    probe.style.pointerEvents = "none";
    document.body.appendChild(probe);
  }

  try {
    const fontSans =
      rootStyle.getPropertyValue("--font-sans").trim() ||
      rootStyle.fontFamily ||
      fallback.fontSans;
    return {
      resolved,
      bgCanvas: resolveCssColor(rootStyle, probe, "--bg-canvas", fallback.bgCanvas),
      bgSurface: resolveCssColor(rootStyle, probe, "--bg-surface", fallback.bgSurface),
      bgSubtle: resolveCssColor(rootStyle, probe, "--bg-subtle", fallback.bgSubtle),
      textPrimary: resolveCssColor(rootStyle, probe, "--text-primary", fallback.textPrimary),
      textSecondary: resolveCssColor(
        rootStyle,
        probe,
        "--text-secondary",
        fallback.textSecondary,
      ),
      borderDefault: resolveCssColor(
        rootStyle,
        probe,
        "--border-default",
        fallback.borderDefault,
      ),
      accent: resolveCssColor(rootStyle, probe, "--accent", fallback.accent),
      fontSans,
    };
  } finally {
    probe?.remove();
  }
}

function sanitizeAndNormalizeMermaidSvg(rawSvg: string): RenderedScene | null {
  const cleanSvg = DOMPurify.sanitize(rawSvg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["style"],
    FORBID_TAGS: ["script", "iframe", "object", "embed"],
  });

  if (typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") {
    const dim = parseSvgDimensions(cleanSvg);
    if (!dim) return null;
    return { svg: cleanSvg, width: dim.width, height: dim.height };
  }

  const doc = new DOMParser().parseFromString(cleanSvg, "image/svg+xml");
  const el = doc.documentElement;
  if (!el || el.tagName.toLowerCase() !== "svg") return null;

  const dim = parseSvgDimensions(cleanSvg);
  if (!dim) return null;

  el.setAttribute("width", `${dim.width}`);
  el.setAttribute("height", `${dim.height}`);
  el.style.removeProperty("max-width");
  for (const shadowed of el.querySelectorAll('[filter*="drop-shadow"]')) {
    shadowed.removeAttribute("filter");
  }

  return {
    svg: new XMLSerializer().serializeToString(el),
    width: dim.width,
    height: dim.height,
  };
}

function drawMermaidCached(
  code: string,
  palette: MermaidThemePalette,
  variant: "default" | "horizontal" = "default",
): Promise<RenderedScene | null> {
  const cacheKey = buildMermaidCacheKey(code, palette, variant);
  const cached = sceneCache.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached.scene);
  }

  // Mermaid 内部存在全局配置状态，串行排队避免多块并发相互覆盖主题
  const task = renderQueue.then(async (): Promise<RenderedScene | null> => {
    const existing = sceneCache.get(cacheKey);
    if (existing) return existing.scene;

    // 必须采用动态 import 懒加载，严禁打入首屏入口主包
    const { default: mermaid } = await import("mermaid");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      themeVariables: buildMermaidThemeVariables(palette),
      fontFamily: palette.fontSans,
      fontSize: 13,
      flowchart: { padding: 12, curve: "basis" },
      sequence: { useMaxWidth: false },
    });

    const parsed = await mermaid.parse(code, { suppressErrors: true });
    if (parsed === false) {
      sceneCache.set(cacheKey, { scene: null });
      return null;
    }

    const renderId = `ag-mermaid-${++renderCounter}`;
    try {
      const { svg } = await mermaid.render(renderId, code);
      const scene = sanitizeAndNormalizeMermaidSvg(svg);
      sceneCache.set(cacheKey, { scene });
      return scene;
    } catch {
      sceneCache.set(cacheKey, { scene: null });
      return null;
    } finally {
      if (typeof document !== "undefined") {
        document.getElementById(`d${renderId}`)?.remove();
        document.getElementById(renderId)?.remove();
      }
    }
  });

  renderQueue = task.catch(() => undefined);
  return task.catch(() => null);
}

async function exportSvgAsPng(
  scene: RenderedScene,
  filename: string,
  background: string,
): Promise<void> {
  const prepared = prepareSvgForExport(scene.svg, {
    width: scene.width,
    height: scene.height,
  });
  if (!prepared) {
    throw new Error("Invalid SVG dimensions");
  }

  const geometry = computePngExportGeometry({
    width: prepared.width,
    height: prepared.height,
  });

  const svgBlob = new Blob([prepared.svg], { type: "image/svg+xml;charset=utf-8" });
  const svgUrl = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.decoding = "sync";
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Failed to decode SVG for PNG export"));
      image.src = svgUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = geometry.canvasWidth;
    canvas.height = geometry.canvasHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context unavailable");
    }

    ctx.fillStyle = background;
    ctx.fillRect(0, 0, geometry.canvasWidth, geometry.canvasHeight);
    ctx.drawImage(
      img,
      geometry.drawX,
      geometry.drawY,
      geometry.drawWidth,
      geometry.drawHeight,
    );

    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    });

    const link = document.createElement("a");
    link.download = filename;
    if (pngBlob) {
      const pngUrl = URL.createObjectURL(pngBlob);
      try {
        link.href = pngUrl;
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
      }
    } else {
      link.href = canvas.toDataURL("image/png");
      document.body.appendChild(link);
      link.click();
      link.remove();
    }
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

export function MermaidBlock(props: MermaidBlockProps): JSX.Element {
  let hostEl: HTMLDivElement | undefined;

  const [quietReached, setQuietReached] = createSignal(false);
  const [containerWidth, setContainerWidth] = createSignal(0);
  const [palette, setPalette] = createSignal<MermaidThemePalette>(
    readDocumentMermaidPalette(resolvedTheme()),
  );
  const [paletteSig, setPaletteSig] = createSignal(buildMermaidPaletteSignature(palette()));

  const [renderState, setRenderState] = createSignal<{
    code: string;
    sig: string;
    primary: RenderedScene | null;
    horizontal: RenderedScene | null;
  } | null>(null);

  const [viewMode, setViewMode] = createSignal<"diagram" | "source">("diagram");
  const [copied, setCopied] = createSignal(false);
  const [exporting, setExporting] = createSignal(false);
  const [exportFailed, setExportFailed] = createSignal(false);

  const labels = createMemo<Required<MermaidBlockLabels>>(() => ({
    ...DEFAULT_MERMAID_BLOCK_LABELS,
    ...props.labels,
  }));

  const guard = createMemo(() => checkMermaidGuard(props.code));

  // 流式保护：当 streaming && fenceOpen 时展示骨架；若源码超过 3 秒无变化则放行渲染
  createEffect(() => {
    const streaming = Boolean(props.streaming);
    const fenceOpen = Boolean(props.fenceOpen);
    const _code = props.code;
    void _code;

    setQuietReached(false);
    if (!streaming || !fenceOpen) return;

    const timer = window.setTimeout(() => {
      setQuietReached(true);
    }, MERMAID_STREAM_QUIET_MS);

    onCleanup(() => {
      window.clearTimeout(timer);
    });
  });

  const isStreamingPlaceholder = createMemo(
    () => Boolean(props.streaming && props.fenceOpen) && !quietReached(),
  );

  // 监听容器宽度（用于窄栏缩放及智能横纵决策）与主题 / 主题插件变量变化
  onMount(() => {
    if (hostEl && typeof ResizeObserver !== "undefined") {
      setContainerWidth(hostEl.clientWidth);
      const ro = new ResizeObserver(() => {
        if (hostEl) setContainerWidth(hostEl.clientWidth);
      });
      ro.observe(hostEl);
      onCleanup(() => ro.disconnect());
    }

    let syncTimer: number | undefined;
    const syncPalette = (immediate = false) => {
      const run = () => {
        const next = readDocumentMermaidPalette(resolvedTheme());
        const nextSig = buildMermaidPaletteSignature(next);
        if (nextSig !== paletteSig()) {
          setPalette(next);
          setPaletteSig(nextSig);
        }
      };
      if (syncTimer !== undefined) {
        window.clearTimeout(syncTimer);
        syncTimer = undefined;
      }
      if (immediate) {
        run();
      } else {
        syncTimer = window.setTimeout(run, 80);
      }
    };

    syncPalette(true);

    const unsubscribeTheme = subscribeThemeChanges(() => {
      // 等待 DOM 上的 data-theme 与样式变量同步完成后读取
      syncPalette(false);
    });

    let observer: MutationObserver | undefined;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      observer = new MutationObserver(() => {
        syncPalette(false);
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "style"],
      });
    }

    onCleanup(() => {
      if (syncTimer !== undefined) window.clearTimeout(syncTimer);
      unsubscribeTheme();
      observer?.disconnect();
    });
  });

  // 核心渲染管线：支持 LRU 同步命中、防抖、防竞态与智能横纵试算
  let latestRequestId = 0;
  createEffect(() => {
    const code = props.code;
    const currentGuard = guard();
    const currentPalette = palette();
    const sig = paletteSig();

    if (isStreamingPlaceholder() || !currentGuard.ok) {
      return;
    }

    const requestId = ++latestRequestId;
    const defaultKey = buildMermaidCacheKey(code, currentPalette, "default");
    const cachedDefault = sceneCache.get(defaultKey);

    // 检查是否直接命中全量缓存
    if (cachedDefault) {
      const primary = cachedDefault.scene;
      let horizontal: RenderedScene | null = null;
      if (primary && shouldTryHorizontalLayout({ width: primary.width, height: primary.height })) {
        const rewritten = rewriteFlowchartToHorizontal(code);
        if (rewritten) {
          const cachedHoriz = sceneCache.get(
            buildMermaidCacheKey(rewritten, currentPalette, "horizontal"),
          );
          if (cachedHoriz) {
            horizontal = cachedHoriz.scene;
          }
        }
      }
      setRenderState({ code, sig, primary, horizontal });
      // 若竖版命中但横版尚未试算，在后台补算一次
      if (
        primary &&
        !horizontal &&
        shouldTryHorizontalLayout({ width: primary.width, height: primary.height })
      ) {
        const rewritten = rewriteFlowchartToHorizontal(code);
        if (rewritten) {
          void drawMermaidCached(rewritten, currentPalette, "horizontal").then((hScene) => {
            if (requestId !== latestRequestId || !hScene) return;
            setRenderState((prev) =>
              prev && prev.code === code && prev.sig === sig
                ? { ...prev, horizontal: hScene }
                : prev,
            );
          });
        }
      }
      return;
    }

    const debounceMs = renderState() === null ? 0 : 120;
    const timer = window.setTimeout(() => {
      void (async () => {
        const primary = await drawMermaidCached(code, currentPalette, "default");
        if (requestId !== latestRequestId) return;

        let horizontal: RenderedScene | null = null;
        if (
          primary &&
          shouldTryHorizontalLayout({ width: primary.width, height: primary.height })
        ) {
          const rewritten = rewriteFlowchartToHorizontal(code);
          if (rewritten) {
            horizontal = await drawMermaidCached(rewritten, currentPalette, "horizontal");
            if (requestId !== latestRequestId) return;
          }
        }

        setRenderState({ code, sig, primary, horizontal });
      })();
    }, debounceMs);

    onCleanup(() => {
      window.clearTimeout(timer);
    });
  });

  // 复制成功提示自动复位
  createEffect(() => {
    if (!copied()) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    onCleanup(() => window.clearTimeout(timer));
  });

  // 导出失败提示自动复位
  createEffect(() => {
    if (!exportFailed()) return;
    const timer = window.setTimeout(() => setExportFailed(false), 2200);
    onCleanup(() => window.clearTimeout(timer));
  });

  // 当前代码与主题匹配的渲染结果（避免闪现旧代码对应的旧图）
  const matchedState = createMemo(() => {
    const state = renderState();
    if (!state) return null;
    if (state.code !== props.code) return null;
    return state;
  });

  const activeScene = createMemo<RenderedScene | null>(() => {
    const state = matchedState();
    if (!state || !state.primary) return null;
    if (
      state.horizontal &&
      shouldPreferHorizontalLayout(
        { width: state.primary.width, height: state.primary.height },
        { width: state.horizontal.width, height: state.horizontal.height },
        containerWidth(),
      )
    ) {
      return state.horizontal;
    }
    return state.primary;
  });

  const diagramScale = createMemo(() => {
    const scene = activeScene();
    if (!scene) return 1;
    const width = containerWidth();
    if (width <= 0) return 1;
    // 预留卡片内边距，防止窄栏下横向溢出
    const usable = Math.max(120, width - 32);
    return Math.min(1, usable / scene.width);
  });

  const exportFilename = createMemo(() =>
    buildMermaidExportFilename(props.code, props.title || "mermaid"),
  );

  const handleCopySource = async (event?: MouseEvent) => {
    event?.stopPropagation();
    const ok = await copyText(props.code);
    if (ok) {
      setCopied(true);
      props.onCopySource?.(props.code);
    }
  };

  const handleOpenLightbox = (event?: MouseEvent) => {
    event?.stopPropagation();
    const scene = activeScene();
    if (!scene || !props.onOpenLightbox) return;
    props.onOpenLightbox({
      kind: "svg",
      svg: scene.svg,
      title: props.title || labels().diagramLabel,
      filename: exportFilename(),
      background: palette().bgCanvas,
    });
  };

  const handleExportPng = async (event?: MouseEvent) => {
    event?.stopPropagation();
    const scene = activeScene();
    if (!scene || exporting()) return;

    setExporting(true);
    setExportFailed(false);
    try {
      await exportSvgAsPng(scene, exportFilename(), palette().bgCanvas);
    } catch (error) {
      setExportFailed(true);
      props.onExportError?.(error);
    } finally {
      setExporting(false);
    }
  };

  const renderCodeFallback = (
    reason: MermaidFallbackReason,
    canViewDiagram: boolean,
  ): JSX.Element => {
    if (props.renderFallbackCode) {
      return props.renderFallbackCode(props.code, {
        reason,
        canViewDiagram,
        onViewDiagram: () => setViewMode("diagram"),
      });
    }

    const hintText = () => {
      if (reason === "too-large") return labels().fallbackTooLarge;
      if (reason === "parse-error") return labels().fallbackParseError;
      return "";
    };

    return (
      <div class="ag-mermaid-fallback" data-fallback-reason={reason}>
        <div class="ag-mermaid-fallback-header">
          <div class="ag-mermaid-fallback-meta">
            <span class="ag-mermaid-lang">mermaid</span>
            <Show when={hintText()}>
              <span class="ag-mermaid-fallback-hint">{hintText()}</span>
            </Show>
          </div>
          <div class="ag-mermaid-fallback-actions">
            <Show when={canViewDiagram}>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setViewMode("diagram")}
                title={labels().viewDiagram}
              >
                <Eye size={ICON_SIZE.sm} />
                <span>{labels().viewDiagram}</span>
              </Button>
            </Show>
            <Button
              variant="ghost"
              size="sm"
              onClick={handleCopySource}
              title={copied() ? labels().copied : labels().copySource}
            >
              <Show when={copied()} fallback={<Copy size={ICON_SIZE.sm} />}>
                <Check size={ICON_SIZE.sm} />
              </Show>
              <span>{copied() ? labels().copied : labels().copySource}</span>
            </Button>
          </div>
        </div>
        <pre class="ag-mermaid-code-pre">
          <code>{props.code}</code>
        </pre>
      </div>
    );
  };

  const viewState = createMemo<
    "streaming" | "too-large" | "loading" | "parse-error" | "source" | "diagram"
  >(() => {
    if (isStreamingPlaceholder()) return "streaming";
    if (!guard().ok) return "too-large";
    const state = matchedState();
    if (!state) return "loading";
    if (!state.primary) return "parse-error";
    if (viewMode() === "source") return "source";
    return "diagram";
  });

  return (
    <div
      ref={(el) => {
        hostEl = el;
      }}
      class={props.class ? `ag-mermaid-block ${props.class}` : "ag-mermaid-block"}
      data-mermaid-state={viewState()}
    >
      <Switch>
        <Match when={viewState() === "streaming" || viewState() === "loading"}>
          <div
            class="ag-mermaid-skeleton"
            classList={{ "is-quiet": viewState() === "loading" }}
            role="status"
            aria-label={labels().rendering}
          >
            <div class="ag-mermaid-skeleton-sheen" aria-hidden="true" />
            <span class="ag-mermaid-skeleton-label">{labels().rendering}</span>
          </div>
        </Match>

        <Match when={viewState() === "too-large"}>
          {renderCodeFallback("too-large", false)}
        </Match>

        <Match when={viewState() === "parse-error"}>
          {renderCodeFallback("parse-error", false)}
        </Match>

        <Match when={viewState() === "source"}>
          {renderCodeFallback("source", true)}
        </Match>

        <Match when={viewState() === "diagram" && activeScene()}>
          {(scene) => {
            const scaledWidth = () => Math.round(scene().width * diagramScale());
            const scaledHeight = () => Math.round(scene().height * diagramScale());
            const canExpand = () => Boolean(props.onOpenLightbox);

            return (
              <div
                class="ag-mermaid-surface"
                classList={{ "is-toolbar-pinned": copied() || exporting() || exportFailed() }}
              >
                <div
                  class="ag-mermaid-canvas"
                  classList={{ "is-clickable": canExpand() }}
                  role={canExpand() ? "button" : "img"}
                  tabIndex={canExpand() ? 0 : undefined}
                  aria-label={props.title || labels().diagramLabel}
                  onClick={canExpand() ? handleOpenLightbox : undefined}
                  onKeyDown={
                    canExpand()
                      ? (event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            handleOpenLightbox();
                          }
                        }
                      : undefined
                  }
                >
                  <div
                    class="ag-mermaid-svg"
                    style={{
                      width: `${scaledWidth()}px`,
                      height: `${scaledHeight()}px`,
                    }}
                    innerHTML={scene().svg}
                  />
                </div>

                <div class="ag-mermaid-toolbar" role="toolbar" aria-label={labels().diagramLabel}>
                  <IconButton
                    size="sm"
                    variant="ghost"
                    label={labels().viewSource}
                    onClick={(event) => {
                      event.stopPropagation();
                      setViewMode("source");
                    }}
                  >
                    <Code2 size={ICON_SIZE.sm} />
                  </IconButton>

                  <IconButton
                    size="sm"
                    variant="ghost"
                    label={copied() ? labels().copied : labels().copySource}
                    active={copied()}
                    onClick={handleCopySource}
                  >
                    <Show when={copied()} fallback={<Copy size={ICON_SIZE.sm} />}>
                      <Check size={ICON_SIZE.sm} />
                    </Show>
                  </IconButton>

                  <IconButton
                    size="sm"
                    variant="ghost"
                    label={labels().expand}
                    disabled={!canExpand()}
                    onClick={handleOpenLightbox}
                  >
                    <Maximize2 size={ICON_SIZE.sm} />
                  </IconButton>

                  <IconButton
                    size="sm"
                    variant="ghost"
                    label={
                      exporting()
                        ? labels().exportingPng
                        : exportFailed()
                          ? labels().exportFailed
                          : labels().exportPng
                    }
                    disabled={exporting()}
                    onClick={handleExportPng}
                  >
                    <Show
                      when={exporting()}
                      fallback={<Download size={ICON_SIZE.sm} />}
                    >
                      <Loader2 size={ICON_SIZE.sm} class="ag-mermaid-spin" />
                    </Show>
                  </IconButton>
                </div>
              </div>
            );
          }}
        </Match>
      </Switch>
    </div>
  );
}
