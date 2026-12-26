export type RectLike = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type SizeLike = {
  width: number;
  height: number;
};

export type RemotePoint = {
  x: number;
  y: number;
};

export type RemoteBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export const WHEEL_LINE_HEIGHT_PX = 40;
export const WHEEL_PAGE_HEIGHT_RATIO = 0.85;

const ALLOWED_CSS_CURSORS: ReadonlySet<string> = new Set([
  "auto",
  "default",
  "none",
  "context-menu",
  "help",
  "pointer",
  "progress",
  "wait",
  "cell",
  "crosshair",
  "text",
  "vertical-text",
  "alias",
  "copy",
  "move",
  "no-drop",
  "not-allowed",
  "grab",
  "grabbing",
  "all-scroll",
  "col-resize",
  "row-resize",
  "n-resize",
  "e-resize",
  "s-resize",
  "w-resize",
  "ne-resize",
  "nw-resize",
  "se-resize",
  "sw-resize",
  "ew-resize",
  "ns-resize",
  "nesw-resize",
  "nwse-resize",
  "zoom-in",
  "zoom-out",
]);

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

export function clientToRemotePoint(
  clientX: number,
  clientY: number,
  canvasRect: RectLike,
  viewport: SizeLike,
): RemotePoint {
  const vw = Math.max(1, Math.round(viewport.width));
  const vh = Math.max(1, Math.round(viewport.height));
  if (canvasRect.width <= 0 || canvasRect.height <= 0) {
    return { x: 0, y: 0 };
  }
  const scaleX = vw / canvasRect.width;
  const scaleY = vh / canvasRect.height;
  const x = clamp(Math.round((clientX - canvasRect.left) * scaleX), 0, vw - 1);
  const y = clamp(Math.round((clientY - canvasRect.top) * scaleY), 0, vh - 1);
  return { x, y };
}

export function remotePointToCanvasCss(
  point: RemotePoint,
  canvasSize: SizeLike,
  viewport: SizeLike,
): RemotePoint {
  if (viewport.width <= 0 || viewport.height <= 0 || canvasSize.width <= 0 || canvasSize.height <= 0) {
    return { x: 0, y: 0 };
  }
  const scaleX = canvasSize.width / viewport.width;
  const scaleY = canvasSize.height / viewport.height;
  return {
    x: clamp(point.x * scaleX, 0, canvasSize.width),
    y: clamp(point.y * scaleY, 0, canvasSize.height),
  };
}

export function remoteRectToCanvasCss(
  box: RemoteBox,
  canvasSize: SizeLike,
  viewport: SizeLike,
): RemoteBox {
  if (viewport.width <= 0 || viewport.height <= 0 || canvasSize.width <= 0 || canvasSize.height <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const scaleX = canvasSize.width / viewport.width;
  const scaleY = canvasSize.height / viewport.height;
  const x = clamp(box.x * scaleX, 0, canvasSize.width);
  const y = clamp(box.y * scaleY, 0, canvasSize.height);
  const width = clamp(box.width * scaleX, 0, Math.max(0, canvasSize.width - x));
  const height = clamp(box.height * scaleY, 0, Math.max(0, canvasSize.height - y));
  return { x, y, width, height };
}

export function sanitizeCssCursor(raw?: string | null): string {
  if (typeof raw !== "string") return "default";
  const normalized = raw.trim().toLowerCase();
  return ALLOWED_CSS_CURSORS.has(normalized) ? normalized : "default";
}

export function computeModifierMask(event: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  let mask = 0;
  if (event.altKey) mask |= 1;
  if (event.ctrlKey) mask |= 2;
  if (event.metaKey) mask |= 4;
  if (event.shiftKey) mask |= 8;
  return mask;
}

export function mapMouseButtonName(button: number): "left" | "middle" | "right" | "back" | "forward" | "none" {
  switch (button) {
    case 0:
      return "left";
    case 1:
      return "middle";
    case 2:
      return "right";
    case 3:
      return "back";
    case 4:
      return "forward";
    default:
      return "none";
  }
}

export function normalizeWheelDeltas(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  viewportHeight: number,
): { deltaX: number; deltaY: number } {
  const safeX = Number.isFinite(deltaX) ? deltaX : 0;
  const safeY = Number.isFinite(deltaY) ? deltaY : 0;
  if (deltaMode === 1) {
    return {
      deltaX: safeX * WHEEL_LINE_HEIGHT_PX,
      deltaY: safeY * WHEEL_LINE_HEIGHT_PX,
    };
  }
  if (deltaMode === 2) {
    const pageStep = Math.max(120, Math.round((Number.isFinite(viewportHeight) ? viewportHeight : 600) * WHEEL_PAGE_HEIGHT_RATIO));
    return {
      deltaX: safeX * pageStep,
      deltaY: safeY * pageStep,
    };
  }
  return { deltaX: safeX, deltaY: safeY };
}

export type CoalescedWheelSample = {
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
  modifiers: number;
};

export function createWheelCoalescer(options: {
  onFlush: (sample: CoalescedWheelSample) => void;
  getIntervalMs?: () => number;
  schedule?: (cb: () => void, ms: number) => number;
  cancel?: (handle: number) => void;
}) {
  const getInterval = options.getIntervalMs ?? (() => 16);
  const schedule = options.schedule ?? ((cb, ms) => globalThis.setTimeout(cb, ms) as unknown as number);
  const cancel = options.cancel ?? ((id) => globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>));

  let timer: number | null = null;
  let pending: CoalescedWheelSample | null = null;

  function flush(): void {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
    if (!pending) return;
    const next = pending;
    pending = null;
    if (next.deltaX !== 0 || next.deltaY !== 0) {
      options.onFlush(next);
    }
  }

  function push(sample: CoalescedWheelSample): void {
    if (sample.deltaX === 0 && sample.deltaY === 0) return;
    if (pending) {
      pending.x = sample.x;
      pending.y = sample.y;
      pending.modifiers = sample.modifiers;
      pending.deltaX += sample.deltaX;
      pending.deltaY += sample.deltaY;
    } else {
      pending = { ...sample };
    }
    if (timer === null) {
      const interval = Math.max(8, Math.round(getInterval()));
      timer = schedule(() => {
        timer = null;
        flush();
      }, interval);
    }
  }

  function dispose(): void {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
    pending = null;
  }

  return { push, flush, dispose };
}

export function createMultiClickTracker(options?: {
  windowMs?: number;
  maxDistPx?: number;
}) {
  const windowMs = options?.windowMs ?? 350;
  const maxDistPx = options?.maxDistPx ?? 4;
  let lastTs = 0;
  let lastX = 0;
  let lastY = 0;
  let lastButton = -1;
  let count = 0;

  return {
    record(x: number, y: number, button: number, now: number): number {
      const withinTime = now - lastTs <= windowMs;
      const withinDist = Math.hypot(x - lastX, y - lastY) <= maxDistPx;
      if (withinTime && withinDist && button === lastButton) {
        count = Math.min(3, count + 1);
      } else {
        count = 1;
      }
      lastTs = now;
      lastX = x;
      lastY = y;
      lastButton = button;
      return count;
    },
    reset(): void {
      count = 0;
      lastTs = 0;
      lastButton = -1;
    },
  };
}
