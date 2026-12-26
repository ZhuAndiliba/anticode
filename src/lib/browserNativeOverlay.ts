/**
 * Pure geometry & overlay-obstruction logic for OS-native child WebViews
 * (`tauri::Window::add_child`).
 *
 * Because native OS sub-WebViews always composite above the host DOM, we hide them
 * immediately whenever a host modal backdrop or overlapping popup/menu appears, and
 * restore them the instant the obstruction clears.
 */

export type NativeStageRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type BrowserEngineModeValue = "native" | "chrome";

export const MIN_NATIVE_VIEWPORT_PX = 40;
export const FULLSCREEN_VIEWPORT_COVERAGE_RATIO = 0.75;
export const FLOATING_OVERLAY_MIN_Z_INDEX = 20;

/**
 * Layer 1 (explicit semantics): Full-viewport backdrops, native `<dialog open>` modals,
 * and modal dialogs that always cover or block the host workspace (even when the card itself
 * sits over the chat pane, the fullscreen dimmed/blurred backdrop must never be pierced by WKWebView).
 */
export const FULLSCREEN_OVERLAY_SELECTORS = [
  "dialog[open]:not(.ag-browser-modal)",
  '[data-ag-overlay="fullscreen"]:not(.ag-browser-modal-backdrop):not(.ag-browser-modal)',
  ".ag-modal-backdrop:not(.ag-browser-modal-backdrop)",
  ".ag-lightbox-backdrop",
  ".ag-confirm-backdrop",
  ".ag-gsearch-backdrop",
  ".qo-backdrop",
  ".diag-modal-backdrop",
  ".ls-drawer-backdrop",
  ".chat-composer-modal-backdrop",
  ".overlay",
  ".compact-rail-scrim",
  '[role="alertdialog"]',
  '[role="dialog"][aria-modal="true"]:not(.ag-browser-modal)',
] as const;

/**
 * Layer 1 (explicit semantics): Floating menus, popovers, tooltips, and toasts that only require
 * hiding the native stage when their bounding rectangle actually intersects `stageRect`.
 */
export const FLOATING_OVERLAY_SELECTORS = [
  '[data-ag-overlay="true"]',
  '[data-ag-overlay="floating"]',
  '[role="dialog"]:not(.ag-browser-modal)',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  ".ag-ctx-menu",
  ".ag-context-menu",
  ".ctx-menu",
  ".brw-overflow-menu",
  ".ag-dropdown-menu",
  ".ag-popover",
  ".ag-bell-popover",
  ".ag-select-popover",
  ".ag-ws-picker-menu",
  ".ag-theme-menu",
  ".env-switcher-popover",
  ".host-quota-popover",
  ".git-branch-popover",
  ".selection-quote-bar",
  ".md-img-hover-popover",
  ".chat-composer-img-preview-popover.is-portal",
  ".chat-composer-quote-preview-popover.is-portal",
  ".chat-composer-queue-preview-popover.is-portal",
  ".chat-composer-model-popover",
  ".chat-composer-power-popover",
  ".chat-composer-approval-popover",
  ".chat-minimap-tooltip",
  ".ag-toast",
] as const;

/**
 * Layer 2 (generic fallback): Lightweight selector for any custom in-tree fixed backdrop/overlay
 * element that may not be mounted inside a `<Portal>` or carry explicit ARIA/data attributes.
 * Matched elements still pass through `shouldFixedElementObstructNativeStage` (strict fixed +
 * pointer-events + viewport/overlap check) to guarantee zero false positives.
 */
const GENERIC_FIXED_BACKDROP_SELECTOR =
  '[class*="backdrop"]:not(.ag-browser-modal-backdrop), [class*="scrim"], [class*="overlay"]:not(.brw-ai-overlay):not(.brw-connecting-overlay)';

export type ViewportSize = {
  width: number;
  height: number;
};

export type FixedOverlayCandidate = {
  position: string;
  zIndex: string;
  pointerEvents: string;
  rect: NativeStageRect;
  viewport: ViewportSize;
  stageRect: NativeStageRect | null | undefined;
  isSelfBrowserModal?: boolean;
  isPortalChild?: boolean;
};

export function isRenderableNativeRect(rect: NativeStageRect | null | undefined): rect is NativeStageRect {
  if (!rect) return false;
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width >= MIN_NATIVE_VIEWPORT_PX &&
    rect.height >= MIN_NATIVE_VIEWPORT_PX
  );
}

export function rectsOverlap(a: NativeStageRect, b: NativeStageRect): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

export function parseCssZIndex(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "auto") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isFullscreenViewportOverlay(
  rect: NativeStageRect | null | undefined,
  viewport: ViewportSize | null | undefined,
): boolean {
  if (!rect || !viewport) return false;
  if (
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return false;
  }
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return false;
  return (
    rect.width >= viewport.width * FULLSCREEN_VIEWPORT_COVERAGE_RATIO &&
    rect.height >= viewport.height * FULLSCREEN_VIEWPORT_COVERAGE_RATIO
  );
}

/**
 * Pure Layer 2 obstruction classifier for any visible `position: fixed` host element:
 * - Never triggers on browser panel's own standalone modal shell (`isSelfBrowserModal`).
 * - Never triggers on non-interactive decorative/wallpaper layers (`pointer-events: none`).
 * - Always hides native WebView when a fullscreen/near-fullscreen fixed backdrop covers
 *   >= 75% of viewport width & height (even if its inner card sits over the chat pane).
 * - Hides native WebView when a high-stacking (`z-index >= 20` or `<Portal>` child) fixed
 *   floating layer actually intersects `stageRect`.
 */
export function shouldFixedElementObstructNativeStage(candidate: FixedOverlayCandidate): boolean {
  if (candidate.isSelfBrowserModal) return false;
  if (candidate.position.trim().toLowerCase() !== "fixed") return false;
  if (candidate.pointerEvents.trim().toLowerCase() === "none") return false;
  if (
    !Number.isFinite(candidate.rect.width) ||
    !Number.isFinite(candidate.rect.height) ||
    candidate.rect.width <= 1 ||
    candidate.rect.height <= 1
  ) {
    return false;
  }

  const z = parseCssZIndex(candidate.zIndex);
  if (z !== null && z < 0) return false;

  if (isFullscreenViewportOverlay(candidate.rect, candidate.viewport)) {
    // Guard against z-index: 0 background shells mounted inside #root; real backdrops have z >= 1 or live in a Portal.
    if (candidate.isPortalChild) return z === null || z >= 0;
    return z !== null && z >= 1;
  }

  if (!isRenderableNativeRect(candidate.stageRect)) return false;
  const elevated = (z !== null && z >= FLOATING_OVERLAY_MIN_Z_INDEX) || Boolean(candidate.isPortalChild);
  if (!elevated) return false;
  return rectsOverlap(candidate.stageRect, candidate.rect);
}

export function isBrowserSelfModalElement(el: Pick<Element, "classList">): boolean {
  return (
    el.classList.contains("ag-browser-modal-backdrop") ||
    el.classList.contains("ag-browser-modal")
  );
}

export function computeNativeVisibility(params: {
  panelVisible: boolean;
  engineMode: BrowserEngineModeValue;
  hasActiveTab: boolean;
  stageRect: NativeStageRect | null | undefined;
  hasBlockingOverlay: boolean;
  documentHidden?: boolean;
}): boolean {
  if (params.engineMode !== "native") return false;
  if (!params.panelVisible) return false;
  if (!params.hasActiveTab) return false;
  if (params.documentHidden) return false;
  if (params.hasBlockingOverlay) return false;
  return isRenderableNativeRect(params.stageRect);
}

export function normalizeNativeSyncPayload(
  rect: NativeStageRect | null | undefined,
  visible: boolean,
): { x: number; y: number; width: number; height: number; visible: boolean } {
  const safe = isRenderableNativeRect(rect)
    ? {
        x: Math.max(0, Math.round(rect.x)),
        y: Math.max(0, Math.round(rect.y)),
        width: Math.max(MIN_NATIVE_VIEWPORT_PX, Math.round(rect.width)),
        height: Math.max(MIN_NATIVE_VIEWPORT_PX, Math.round(rect.height)),
      }
    : { x: 0, y: 0, width: 0, height: 0 };
  return {
    ...safe,
    visible: visible && safe.width >= MIN_NATIVE_VIEWPORT_PX && safe.height >= MIN_NATIVE_VIEWPORT_PX,
  };
}

export function buildNativeSyncKey(payload: {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}): string {
  return `${payload.visible ? 1 : 0}:${payload.x},${payload.y},${payload.width}x${payload.height}`;
}

function isElementVisuallyShown(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if (el.tagName === "DIALOG" && !el.hasAttribute("open")) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") {
    return false;
  }
  const hasRunningAnimation = Boolean(style.animationName && style.animationName !== "none");
  if (!hasRunningAnimation && Number(style.opacity) === 0) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function collectGenericFixedOverlayCandidates(
  rootDocument: Document,
): { el: HTMLElement; isPortalChild: boolean }[] {
  const results: { el: HTMLElement; isPortalChild: boolean }[] = [];
  const seen = new Set<HTMLElement>();

  const pushUnique = (el: Element | null, isPortalChild: boolean) => {
    if (!(el instanceof HTMLElement) || seen.has(el)) return;
    seen.add(el);
    results.push({ el, isPortalChild });
  };

  // 1. Inspect document.body direct children (excluding #root/#app) plus immediate children
  //    of SolidJS <Portal> anonymous wrapper <div> nodes (zero full-tree DOM walk).
  const body = rootDocument.body;
  if (body) {
    for (const child of Array.from(body.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.id === "root" || child.id === "app") continue;
      pushUnique(child, true);
      if (child.tagName === "DIV" && child.children.length > 0 && child.children.length <= 16) {
        for (const grandChild of Array.from(child.children)) {
          pushUnique(grandChild, true);
        }
      }
    }
  }

  // 2. Inspect any custom in-tree backdrop/scrim/overlay elements that might be `position: fixed`.
  for (const el of Array.from(rootDocument.querySelectorAll(GENERIC_FIXED_BACKDROP_SELECTOR))) {
    pushUnique(el, false);
  }

  return results;
}

/**
 * Inspects the live host DOM to detect whether any modal backdrop, native `<dialog open>`,
 * or overlapping popup/menu/floating layer would be pierced by the OS-native child WebView.
 */
export function detectHostOverlayObstruction(
  stageRect: NativeStageRect | null | undefined,
): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;

  // Layer 1A: Explicit fullscreen modals / backdrops / native `<dialog open>`
  for (const selector of FULLSCREEN_OVERLAY_SELECTORS) {
    const matches = document.querySelectorAll(selector);
    for (const el of matches) {
      if (isBrowserSelfModalElement(el)) continue;
      if (isElementVisuallyShown(el)) return true;
    }
  }

  // Layer 1B: Explicit floating popovers / menus / tooltips / toasts overlapping `stageRect`
  if (isRenderableNativeRect(stageRect)) {
    for (const selector of FLOATING_OVERLAY_SELECTORS) {
      const matches = document.querySelectorAll(selector);
      for (const el of matches) {
        if (isBrowserSelfModalElement(el)) continue;
        if (!isElementVisuallyShown(el)) continue;
        const r = el.getBoundingClientRect();
        if (
          rectsOverlap(stageRect, {
            x: r.left,
            y: r.top,
            width: r.width,
            height: r.height,
          })
        ) {
          return true;
        }
      }
    }
  }

  // Layer 2: Generic future-proof fallback for any visible `position: fixed` Portal / backdrop /
  // elevated floating overlay (zero full-tree traversal, strict non-false-positive guards).
  const viewport: ViewportSize = {
    width: window.innerWidth,
    height: window.innerHeight,
  };
  for (const { el, isPortalChild } of collectGenericFixedOverlayCandidates(document)) {
    if (isBrowserSelfModalElement(el)) continue;
    if (!isElementVisuallyShown(el)) continue;
    const style = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (
      shouldFixedElementObstructNativeStage({
        position: style.position,
        zIndex: style.zIndex,
        pointerEvents: style.pointerEvents,
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        viewport,
        stageRect,
        isSelfBrowserModal: false,
        isPortalChild,
      })
    ) {
      return true;
    }
  }

  return false;
}
