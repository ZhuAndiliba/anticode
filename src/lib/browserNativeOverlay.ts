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

/** Full-viewport backdrop selectors that always cover the native browser stage. */
export const FULLSCREEN_OVERLAY_SELECTORS = [
  ".ag-modal-backdrop:not(.ag-browser-modal-backdrop)",
  ".ag-lightbox-backdrop",
  ".ag-confirm-backdrop",
  '[role="alertdialog"]',
] as const;

/** Floating menus/popovers that only require hiding the native stage if their bounds intersect it. */
export const FLOATING_OVERLAY_SELECTORS = [
  '[role="dialog"]:not(.ag-browser-modal)',
  '[role="menu"]',
  '[role="listbox"]',
  ".ag-context-menu",
  ".ctx-menu",
  ".brw-overflow-menu",
  ".ag-dropdown-menu",
  ".ag-popover",
  '[data-ag-overlay="true"]',
] as const;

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
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

/**
 * Inspects the live host DOM to detect whether any modal backdrop or overlapping popup/menu
 * would be covered by the OS-native child WebView.
 */
export function detectHostOverlayObstruction(
  stageRect: NativeStageRect | null | undefined,
): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;

  for (const selector of FULLSCREEN_OVERLAY_SELECTORS) {
    const matches = document.querySelectorAll(selector);
    for (const el of matches) {
      if (isElementVisuallyShown(el)) return true;
    }
  }

  if (!isRenderableNativeRect(stageRect)) return false;

  for (const selector of FLOATING_OVERLAY_SELECTORS) {
    const matches = document.querySelectorAll(selector);
    for (const el of matches) {
      if (!isElementVisuallyShown(el)) continue;
      // Ignore the browser panel's own standalone modal container
      if (el.classList.contains("ag-browser-modal") || el.closest(".ag-browser-modal-backdrop") === el) {
        continue;
      }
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
  return false;
}
