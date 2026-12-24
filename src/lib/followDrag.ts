export type DragAxis = "x" | "y";

export type DragEndReason =
  | "pointerup"
  | "pointercancel"
  | "buttons-released"
  | "blur"
  | "lostpointercapture"
  | "cancel";

export interface DragTargetLike {
  addEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: boolean | EventListenerOptions,
  ): void;
  setPointerCapture?(pointerId: number): void;
  releasePointerCapture?(pointerId: number): void;
  hasPointerCapture?(pointerId: number): boolean;
}

export interface DragWindowLike {
  addEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: Event) => void,
    options?: boolean | EventListenerOptions,
  ): void;
}

export interface DragBodyLike {
  classList: {
    add(...tokens: string[]): void;
    remove(...tokens: string[]): void;
  };
  style?: {
    cursor?: string;
    userSelect?: string;
  };
}

export interface DragPointerEventLike {
  pointerId: number;
  clientX: number;
  clientY: number;
  buttons?: number;
  currentTarget?: DragTargetLike | null;
}

export interface DragMovePayload {
  event: DragPointerEventLike;
  deltaX: number;
  deltaY: number;
  totalDeltaX: number;
  totalDeltaY: number;
  delta: number;
  totalDelta: number;
  clientX: number;
  clientY: number;
}

export interface DragEndPayload {
  reason: DragEndReason;
  totalDeltaX: number;
  totalDeltaY: number;
  totalDelta: number;
  clientX: number;
  clientY: number;
}

export interface FollowDragOptions {
  axis?: DragAxis;
  cursor?: string;
  bodyClass?: string | readonly string[];
  target?: DragTargetLike | null;
  win?: DragWindowLike | null;
  body?: DragBodyLike | null;
  onMove?: (payload: DragMovePayload) => void;
  onEnd?: (payload: DragEndPayload) => void;
}

function resolveBodyClasses(axis?: DragAxis, bodyClass?: string | readonly string[]): string[] {
  const classes = new Set<string>(["is-resizing"]);
  if (axis === "x") {
    classes.add("is-resizing-col");
  } else if (axis === "y") {
    classes.add("is-resizing-row");
  }
  if (typeof bodyClass === "string") {
    for (const token of bodyClass.split(/\s+/)) {
      if (token) classes.add(token);
    }
  } else if (Array.isArray(bodyClass)) {
    for (const entry of bodyClass) {
      for (const token of entry.split(/\s+/)) {
        if (token) classes.add(token);
      }
    }
  }
  return Array.from(classes);
}

/**
 * 框架无关的指针跟手拖拽控制器。
 *
 * 在 window 捕获阶段监听 pointermove / pointerup / pointercancel，
 * 并同时监听 window blur 与目标元素 lostpointercapture；
 * 当 pointermove 观测到 buttons === 0（在窗口外或 iframe 上松开）时立即结束，
 * 彻底避免拖拽粘手，并保证 body 类名、光标与监听器的幂等、无残留清理。
 */
export function followDrag(
  event: DragPointerEventLike,
  options: FollowDragOptions = {},
): () => void {
  const pointerId = event.pointerId;
  const axis = options.axis;
  const target = options.target !== undefined ? options.target : (event.currentTarget ?? null);
  const win = options.win !== undefined ? options.win : (typeof window !== "undefined" ? window : null);
  const body = options.body !== undefined ? options.body : (typeof document !== "undefined" ? document.body : null);
  const bodyClasses = resolveBodyClasses(axis, options.bodyClass);

  const startX = event.clientX;
  const startY = event.clientY;
  let lastX = startX;
  let lastY = startY;
  let done = false;
  let cursorApplied = false;
  let prevCursor = "";

  if (body) {
    body.classList.add(...bodyClasses);
    if (options.cursor && body.style) {
      prevCursor = body.style.cursor ?? "";
      body.style.cursor = options.cursor;
      cursorApplied = true;
    }
  }

  try {
    target?.setPointerCapture?.(pointerId);
  } catch {
    // 指针已失效或元素不支持捕获时，window 捕获阶段监听仍可兜底。
  }

  const cleanupDomAndListeners = () => {
    try {
      win?.removeEventListener("pointermove", handlePointerMove, true);
      win?.removeEventListener("pointerup", handlePointerUp, true);
      win?.removeEventListener("pointercancel", handlePointerCancel, true);
      win?.removeEventListener("blur", handleBlur);
      target?.removeEventListener("lostpointercapture", handleLostCapture);
    } finally {
      try {
        if (target?.releasePointerCapture) {
          if (!target.hasPointerCapture || target.hasPointerCapture(pointerId)) {
            target.releasePointerCapture(pointerId);
          }
        }
      } catch {
        // 指针捕获可能已由浏览器释放。
      }
      if (body) {
        body.classList.remove(...bodyClasses);
        if (cursorApplied && body.style) {
          body.style.cursor = prevCursor;
          cursorApplied = false;
        }
      }
    }
  };

  const finish = (reason: DragEndReason) => {
    if (done) return;
    done = true;
    cleanupDomAndListeners();
    const totalDeltaX = lastX - startX;
    const totalDeltaY = lastY - startY;
    const totalDelta = axis === "y" ? totalDeltaY : totalDeltaX;
    options.onEnd?.({
      reason,
      totalDeltaX,
      totalDeltaY,
      totalDelta,
      clientX: lastX,
      clientY: lastY,
    });
  };

  const handlePointerMove = (rawEvent: Event) => {
    const ev = rawEvent as unknown as DragPointerEventLike;
    if (ev.pointerId !== pointerId) return;
    if (ev.buttons === 0) {
      finish("buttons-released");
      return;
    }
    const deltaX = ev.clientX - lastX;
    const deltaY = ev.clientY - lastY;
    lastX = ev.clientX;
    lastY = ev.clientY;
    const totalDeltaX = lastX - startX;
    const totalDeltaY = lastY - startY;
    const delta = axis === "y" ? deltaY : deltaX;
    const totalDelta = axis === "y" ? totalDeltaY : totalDeltaX;
    try {
      options.onMove?.({
        event: ev,
        deltaX,
        deltaY,
        totalDeltaX,
        totalDeltaY,
        delta,
        totalDelta,
        clientX: ev.clientX,
        clientY: ev.clientY,
      });
    } catch (error) {
      finish("cancel");
      throw error;
    }
  };

  const handlePointerUp = (rawEvent: Event) => {
    const ev = rawEvent as unknown as DragPointerEventLike;
    if (ev.pointerId !== pointerId) return;
    finish("pointerup");
  };

  const handlePointerCancel = (rawEvent: Event) => {
    const ev = rawEvent as unknown as DragPointerEventLike;
    if (ev.pointerId !== pointerId) return;
    finish("pointercancel");
  };

  const handleBlur = () => {
    finish("blur");
  };

  const handleLostCapture = (rawEvent: Event) => {
    const ev = rawEvent as unknown as Partial<DragPointerEventLike> | undefined;
    if (typeof ev?.pointerId === "number" && ev.pointerId !== pointerId) return;
    finish("lostpointercapture");
  };

  try {
    win?.addEventListener("pointermove", handlePointerMove, true);
    win?.addEventListener("pointerup", handlePointerUp, true);
    win?.addEventListener("pointercancel", handlePointerCancel, true);
    win?.addEventListener("blur", handleBlur);
    target?.addEventListener("lostpointercapture", handleLostCapture);
  } catch (error) {
    cleanupDomAndListeners();
    done = true;
    throw error;
  }

  return () => {
    finish("cancel");
  };
}
