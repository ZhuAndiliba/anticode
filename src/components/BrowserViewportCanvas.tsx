import { Globe, Loader2 } from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import {
  clientToRemotePoint,
  computeModifierMask,
  createMultiClickTracker,
  createWheelCoalescer,
  mapMouseButtonName,
  normalizeWheelDeltas,
  remotePointToCanvasCss,
  remoteRectToCanvasCss,
  sanitizeCssCursor,
  type RemoteBox,
  type RemotePoint,
} from "../lib/browserCoords";
import {
  createBrowserImeController,
  computeImeAnchorCssPos,
  type BrowserDispatchedKeyPayload,
} from "../lib/browserIme";
import type { ViewportLayoutResult } from "../lib/browserLayout";
import { detectHostPlatform } from "../lib/hotkeys";
import { browserPanelText as zh } from "../locales/zh-CN";
import type { BrowserActionOverlayEvent, BrowserControlMode } from "../types";
import { Button, EmptyState, ICON_SIZE } from "./ui";

export type BrowserViewportCanvasProps = {
  tabId: string;
  hasActiveTab: boolean;
  connecting: boolean;
  layout: ViewportLayoutResult;
  preset: "fit" | "desktop" | "mobile";
  controlMode?: BrowserControlMode;
  pickerActive?: boolean;
  cursor: string;
  caretRect: RemoteBox | null;
  rttMs: number | null;
  overlays: readonly BrowserActionOverlayEvent[];
  latestBitmap: ImageBitmap | null;
  frameVersion: number;
  registerFocusIme?: (fn: () => void) => void;
  onContainerResize: (width: number, height: number) => void;
  onHumanInteract: () => void;
  onPointerMove: (payload: { buttons: number; modifiers: number; x: number; y: number }) => void;
  onMouseButton: (payload: {
    eventType: "mousePressed" | "mouseReleased";
    button: "left" | "middle" | "right" | "back" | "forward" | "none";
    buttons: number;
    clickCount: number;
    modifiers: number;
    x: number;
    y: number;
  }) => void;
  onWheel: (payload: {
    modifiers: number;
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
  }) => void;
  onInsertText: (text: string) => void;
  onDispatchKey: (payload: BrowserDispatchedKeyPayload) => void;
  onClipboardCommand: (command: "copy" | "cut") => void;
  onBrowserShortcutAction: (
    action: "reload" | "hardReload" | "back" | "forward" | "newTab" | "focusAddressBar",
  ) => void;
  onContextShortcutMenu?: (anchor: { x: number; y: number }) => void;
  onQuickOpenLocalhost?: () => void;
  onCreateBlankTab?: () => void;
  emptyFallback?: JSX.Element;
};

export function BrowserViewportCanvas(props: BrowserViewportCanvasProps) {
  let stageEl: HTMLDivElement | undefined;
  let canvasEl: HTMLCanvasElement | undefined;
  let imeRef: HTMLTextAreaElement | undefined;

  const [lastClickCssPos, setLastClickCssPos] = createSignal<RemotePoint | null>(null);
  const [composingHint, setComposingHint] = createSignal("");

  const clickTracker = createMultiClickTracker({ windowMs: 350, maxDistPx: 4 });
  const platform = detectHostPlatform();

  // Coalesce pointermove at ~16ms (32ms on high RTT) and flush before clicks
  let moveTimer: number | null = null;
  let pendingMove: { buttons: number; modifiers: number; x: number; y: number } | null = null;

  function flushPendingMove() {
    if (moveTimer !== null) {
      window.clearTimeout(moveTimer);
      moveTimer = null;
    }
    if (!pendingMove) return;
    const sample = pendingMove;
    pendingMove = null;
    props.onPointerMove(sample);
  }

  function scheduleMove(sample: { buttons: number; modifiers: number; x: number; y: number }) {
    pendingMove = sample;
    if (moveTimer !== null) return;
    const interval = (props.rttMs ?? 0) > 60 ? 32 : 16;
    moveTimer = window.setTimeout(() => {
      moveTimer = null;
      flushPendingMove();
    }, interval);
  }

  const wheelCoalescer = createWheelCoalescer({
    onFlush: (sample) => props.onWheel(sample),
    getIntervalMs: () => ((props.rttMs ?? 0) > 60 ? 28 : 16),
  });

  function notifyHumanInteract() {
    if (!props.pickerActive) {
      props.onHumanInteract();
    }
  }

  const imeController = createBrowserImeController({
    platform,
    onInsertText: (text) => {
      notifyHumanInteract();
      props.onInsertText(text);
    },
    onDispatchKey: (payload) => {
      notifyHumanInteract();
      props.onDispatchKey(payload);
    },
    onClipboardCommand: (cmd) => {
      notifyHumanInteract();
      props.onClipboardCommand(cmd);
    },
    onBrowserAction: (action) => props.onBrowserShortcutAction(action),
    onCompositionStateChange: ({ composing, text }) => {
      setComposingHint(composing ? text : "");
    },
  });

  const safeCursor = createMemo(() =>
    props.pickerActive ? "crosshair" : sanitizeCssCursor(props.cursor),
  );

  const imeAnchor = createMemo(() => {
    const caretCss = props.caretRect
      ? remoteRectToCanvasCss(
          props.caretRect,
          { width: props.layout.displayCssWidth, height: props.layout.displayCssHeight },
          { width: props.layout.remoteWidth, height: props.layout.remoteHeight },
        )
      : null;
    return computeImeAnchorCssPos(caretCss, lastClickCssPos(), {
      width: props.layout.displayCssWidth,
      height: props.layout.displayCssHeight,
    });
  });

  function focusImeProxy() {
    if (!imeRef) return;
    imeRef.focus({ preventScroll: true });
  }

  // Draw latest ImageBitmap onto Retina canvas whenever layout or frameVersion updates
  createEffect(() => {
    const bitmap = props.latestBitmap;
    void props.frameVersion;
    const pixelW = props.layout.canvasPixelWidth;
    const pixelH = props.layout.canvasPixelHeight;
    if (!canvasEl) return;
    if (canvasEl.width !== pixelW || canvasEl.height !== pixelH) {
      canvasEl.width = pixelW;
      canvasEl.height = pixelH;
    }
    if (!bitmap) return;
    const ctx = canvasEl.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
    ctx.drawImage(bitmap, 0, 0, canvasEl.width, canvasEl.height);
  });

  onMount(() => {
    props.registerFocusIme?.(focusImeProxy);

    if (stageEl && typeof ResizeObserver !== "undefined") {
      let resizeRaf: number | null = null;
      let lastW = 0;
      let lastH = 0;
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const w = Math.round(entry.contentRect.width);
        const h = Math.round(entry.contentRect.height);
        if (w <= 0 || h <= 0 || (w === lastW && h === lastH)) return;
        lastW = w;
        lastH = h;
        if (resizeRaf !== null) window.cancelAnimationFrame(resizeRaf);
        resizeRaf = window.requestAnimationFrame(() => {
          resizeRaf = null;
          props.onContainerResize(w, h);
        });
      });
      ro.observe(stageEl);
      onCleanup(() => {
        if (resizeRaf !== null) window.cancelAnimationFrame(resizeRaf);
        ro.disconnect();
      });
    }

    // Native non-passive wheel listener so preventDefault() stops outer container scroll & pinch-zoom
    const handleNativeWheel = (event: WheelEvent) => {
      if (!canvasEl || !props.hasActiveTab) return;
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        // Swallow desktop WebView pinch-zoom to protect AntiCode layout
        return;
      }
      notifyHumanInteract();
      const rect = canvasEl.getBoundingClientRect();
      const pt = clientToRemotePoint(event.clientX, event.clientY, rect, {
        width: props.layout.remoteWidth,
        height: props.layout.remoteHeight,
      });
      const norm = normalizeWheelDeltas(
        event.deltaX,
        event.deltaY,
        event.deltaMode,
        props.layout.remoteHeight,
      );
      wheelCoalescer.push({
        x: pt.x,
        y: pt.y,
        deltaX: norm.deltaX,
        deltaY: norm.deltaY,
        modifiers: computeModifierMask(event),
      });
    };

    const el = canvasEl;
    if (el) {
      el.addEventListener("wheel", handleNativeWheel, { passive: false });
      onCleanup(() => el.removeEventListener("wheel", handleNativeWheel));
    }

    onCleanup(() => {
      if (moveTimer !== null) window.clearTimeout(moveTimer);
      wheelCoalescer.dispose();
    });
  });

  function pointerToRemote(event: PointerEvent) {
    if (!canvasEl) return { x: 0, y: 0, cssX: 0, cssY: 0 };
    const rect = canvasEl.getBoundingClientRect();
    const remote = clientToRemotePoint(event.clientX, event.clientY, rect, {
      width: props.layout.remoteWidth,
      height: props.layout.remoteHeight,
    });
    return {
      x: remote.x,
      y: remote.y,
      cssX: Math.max(0, event.clientX - rect.left),
      cssY: Math.max(0, event.clientY - rect.top),
    };
  }

  function handlePointerDown(event: PointerEvent & { currentTarget: HTMLCanvasElement }) {
    if (!props.hasActiveTab) return;
    event.preventDefault();
    notifyHumanInteract();
    focusImeProxy();

    if (event.button === 3) {
      props.onBrowserShortcutAction("back");
      return;
    }
    if (event.button === 4) {
      props.onBrowserShortcutAction("forward");
      return;
    }

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic events in tests may not support pointer capture
    }

    const mapped = pointerToRemote(event);
    if (event.button === 0) {
      setLastClickCssPos({ x: mapped.cssX, y: mapped.cssY });
    }
    flushPendingMove();
    const clickCount = clickTracker.record(mapped.x, mapped.y, event.button, performance.now());
    props.onMouseButton({
      eventType: "mousePressed",
      button: mapMouseButtonName(event.button),
      buttons: event.buttons,
      clickCount,
      modifiers: computeModifierMask(event),
      x: mapped.x,
      y: mapped.y,
    });
  }

  function handlePointerMove(event: PointerEvent) {
    if (!props.hasActiveTab) return;
    const mapped = pointerToRemote(event);
    scheduleMove({
      buttons: event.buttons,
      modifiers: computeModifierMask(event),
      x: mapped.x,
      y: mapped.y,
    });
  }

  function handlePointerUp(event: PointerEvent & { currentTarget: HTMLCanvasElement }) {
    if (!props.hasActiveTab) return;
    if (event.button === 3 || event.button === 4) return;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore capture release error
    }
    const mapped = pointerToRemote(event);
    flushPendingMove();
    props.onMouseButton({
      eventType: "mouseReleased",
      button: mapMouseButtonName(event.button),
      buttons: event.buttons,
      clickCount: 1,
      modifiers: computeModifierMask(event),
      x: mapped.x,
      y: mapped.y,
    });
  }

  function handleContextMenu(event: MouseEvent) {
    if (!props.hasActiveTab) return;
    event.preventDefault();
    if (event.shiftKey && props.onContextShortcutMenu) {
      props.onContextShortcutMenu({ x: event.clientX, y: event.clientY });
    }
  }

  return (
    <div
      ref={stageEl}
      class="brw-stage ag-browser-stage"
      classList={{
        "is-framed": props.preset !== "fit",
        "is-mobile": props.preset === "mobile",
      }}
    >
      <Show
        when={props.hasActiveTab}
        fallback={
          props.emptyFallback ?? (
            <EmptyState
              icon={<Globe size={ICON_SIZE.lg} />}
              title={zh.emptyStageTitle}
              description={zh.emptyStageDesc}
              actions={
                <>
                  <Show when={props.onQuickOpenLocalhost}>
                    <Button variant="primary" size="md" onClick={props.onQuickOpenLocalhost}>
                      {zh.quickOpenLocalhost}
                    </Button>
                  </Show>
                  <Show when={props.onCreateBlankTab}>
                    <Button variant="secondary" size="md" onClick={props.onCreateBlankTab}>
                      {zh.openFirstTab}
                    </Button>
                  </Show>
                </>
              }
            />
          )
        }
      >
        <div
          class="brw-canvas-frame"
          classList={{
            "is-desktop-frame": props.preset === "desktop",
            "is-mobile-frame": props.preset === "mobile",
            "is-ai-controlling": props.controlMode === "ai_controlling",
            "is-human-takeover": props.controlMode === "human_takeover",
            "is-picker-active": Boolean(props.pickerActive),
          }}
          style={{
            width: `${props.layout.displayCssWidth}px`,
            height: `${props.layout.displayCssHeight}px`,
            cursor: safeCursor(),
          }}
        >
          <canvas
            ref={canvasEl}
            class="brw-canvas"
            aria-label={zh.canvasAriaLabel}
            style={{
              width: `${props.layout.displayCssWidth}px`,
              height: `${props.layout.displayCssHeight}px`,
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onContextMenu={handleContextMenu}
          />

          {/* Hidden IME Proxy Textarea anchored dynamically to caret / click coordinate */}
          <textarea
            ref={imeRef}
            class="ag-browser-ime-proxy"
            data-ag-browser-ime="true"
            aria-label={zh.imeProxyAriaLabel}
            autocapitalize="off"
            autocomplete="off"
            autocorrect="off"
            spellcheck={false}
            style={{
              transform: `translate3d(${imeAnchor().x}px, ${imeAnchor().y}px, 0)`,
            }}
            onCompositionStart={() => imeController.handleCompositionStart()}
            onCompositionUpdate={(e) => imeController.handleCompositionUpdate(e.data ?? "")}
            onCompositionEnd={(e) => {
              const fallback = e.currentTarget.value;
              imeController.handleCompositionEnd(e.data ?? "", fallback);
              e.currentTarget.value = "";
            }}
            onKeyDown={(e) => {
              const res = imeController.handleKeyDown({
                key: e.key,
                code: e.code,
                keyCode: e.keyCode,
                isComposing: e.isComposing,
                ctrlKey: e.ctrlKey,
                metaKey: e.metaKey,
                shiftKey: e.shiftKey,
                altKey: e.altKey,
                repeat: e.repeat,
              });
              if (res.preventDefault) e.preventDefault();
              if (res.stopPropagation) e.stopPropagation();
            }}
            onKeyUp={(e) => {
              const handled = imeController.handleKeyUp({
                key: e.key,
                code: e.code,
                keyCode: e.keyCode,
                isComposing: e.isComposing,
                ctrlKey: e.ctrlKey,
                metaKey: e.metaKey,
                shiftKey: e.shiftKey,
                altKey: e.altKey,
              });
              if (handled) {
                e.preventDefault();
                e.stopPropagation();
              }
            }}
            onInput={(e) => {
              if (imeController.isComposing()) return;
              const val = e.currentTarget.value;
              e.currentTarget.value = "";
              if (val) {
                imeController.handleInputFallback(val);
              }
            }}
            onPaste={(e) => {
              e.preventDefault();
              e.stopPropagation();
              const text = e.clipboardData?.getData("text/plain") ?? "";
              e.currentTarget.value = "";
              if (text) {
                imeController.handlePasteText(text);
              }
            }}
          />

          <Show when={composingHint()}>
            {(hint) => (
              <div
                class="brw-ime-preedit"
                style={{
                  transform: `translate3d(${imeAnchor().x}px, ${Math.max(4, imeAnchor().y - 24)}px, 0)`,
                }}
              >
                {hint()}
              </div>
            )}
          </Show>

          {/* AI Action Visual Highlight Overlay Layer */}
          <svg
            class="brw-ai-overlay"
            viewBox={`0 0 ${props.layout.displayCssWidth} ${props.layout.displayCssHeight}`}
            aria-hidden="true"
          >
            <For each={props.overlays}>
              {(item) => {
                const pt = () =>
                  remotePointToCanvasCss(
                    item.point,
                    { width: props.layout.displayCssWidth, height: props.layout.displayCssHeight },
                    { width: props.layout.remoteWidth, height: props.layout.remoteHeight },
                  );
                const box = () =>
                  item.rect
                    ? remoteRectToCanvasCss(
                        item.rect,
                        { width: props.layout.displayCssWidth, height: props.layout.displayCssHeight },
                        { width: props.layout.remoteWidth, height: props.layout.remoteHeight },
                      )
                    : null;
                return (
                  <g class={`brw-ai-fx brw-ai-fx--${item.kind}`}>
                    <Show when={box()}>
                      {(b) => (
                        <rect
                          class="brw-ai-box"
                          x={b().x}
                          y={b().y}
                          width={Math.max(4, b().width)}
                          height={Math.max(4, b().height)}
                          rx={4}
                        />
                      )}
                    </Show>
                    <circle class="brw-ai-ring" cx={pt().x} cy={pt().y} r={14} />
                    <circle class="brw-ai-center" cx={pt().x} cy={pt().y} r={3} />
                  </g>
                );
              }}
            </For>
          </svg>

          <Show when={props.connecting && !props.latestBitmap}>
            <div class="brw-connecting-overlay" role="status" aria-live="polite">
              <Loader2 size={ICON_SIZE.md} class="brw-spin" />
              <span>{zh.connectingStream}</span>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}
