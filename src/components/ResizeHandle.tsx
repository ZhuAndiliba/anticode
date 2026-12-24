import { createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import "./ResizeHandle.css";
import { followDrag, type DragEndReason, type DragMovePayload } from "../lib/followDrag";
import { resizeHandleText as zh } from "../locales/zh-CN";

const KEYBOARD_STEP = 16;

export interface ResizeDragMoveDetail {
  delta: number;
  totalDelta: number;
  clientX: number;
  clientY: number;
}

export interface ResizeDragEndDetail {
  totalDelta: number;
  reason: DragEndReason;
  clientX: number;
  clientY: number;
}

export interface ResizeHandleProps {
  direction?: "horizontal" | "vertical";
  /** 兼容既有接口：每次增量调整与键盘方向键步进回调。若提供了 onDragMove，指针拖拽走 onDragMove，键盘仍走 onResize。 */
  onResize?: (delta: number) => void;
  onReset?: () => void;
  /** 指针拖拽开始时回调，可在此记录起始尺寸 */
  onDragStart?: (event: PointerEvent) => void;
  /** 指针拖拽移动时按帧合并回调，适合直接更新目标容器 CSS 变量而不触发高频持久化 */
  onDragMove?: (detail: ResizeDragMoveDetail) => void;
  /** 指针拖拽结束时回调（仅触发一次），适合提交最终尺寸到响应式状态与本地存储 */
  onDragEnd?: (detail: ResizeDragEndDetail) => void;
  /** 隐藏分割线（兼容折叠态平滑隐藏，如侧栏收起时） */
  hidden?: boolean;
  ariaLabel?: string;
  class?: string;
}

export function ResizeHandle(props: ResizeHandleProps): JSX.Element {
  const [dragging, setDragging] = createSignal(false);
  let cancelActiveDrag: (() => void) | null = null;
  let rafId = 0;

  const isVertical = () => props.direction === "vertical";

  function cancelPendingFrame(): void {
    if (rafId !== 0 && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
  }

  function stopDrag(): void {
    cancelPendingFrame();
    const cancel = cancelActiveDrag;
    cancelActiveDrag = null;
    cancel?.();
  }

  createEffect(() => {
    if (props.hidden && cancelActiveDrag) {
      stopDrag();
    }
  });

  onCleanup(() => {
    stopDrag();
  });

  function handlePointerDown(event: PointerEvent & { currentTarget: HTMLDivElement }): void {
    if (event.button !== 0 || props.hidden) return;
    event.preventDefault();
    stopDrag();

    const vertical = isVertical();
    const useDragCallbacks = typeof props.onDragMove === "function";
    let pendingDelta = 0;
    let lastMove: DragMovePayload | null = null;

    const flushMove = () => {
      rafId = 0;
      if (!lastMove || pendingDelta === 0) return;
      const delta = pendingDelta;
      const snapshot = lastMove;
      pendingDelta = 0;
      if (useDragCallbacks) {
        props.onDragMove?.({
          delta,
          totalDelta: snapshot.totalDelta,
          clientX: snapshot.clientX,
          clientY: snapshot.clientY,
        });
      } else {
        props.onResize?.(delta);
      }
    };

    setDragging(true);
    props.onDragStart?.(event);

    cancelActiveDrag = followDrag(event, {
      axis: vertical ? "y" : "x",
      onMove: (payload) => {
        if (payload.delta === 0) return;
        pendingDelta += payload.delta;
        lastMove = payload;
        if (typeof requestAnimationFrame === "function") {
          if (rafId === 0) {
            rafId = requestAnimationFrame(flushMove);
          }
        } else {
          flushMove();
        }
      },
      onEnd: (endPayload) => {
        cancelPendingFrame();
        flushMove();
        cancelActiveDrag = null;
        setDragging(false);
        props.onDragEnd?.({
          totalDelta: endPayload.totalDelta,
          reason: endPayload.reason,
          clientX: endPayload.clientX,
          clientY: endPayload.clientY,
        });
      },
    });
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (props.hidden) return;
    const vertical = isVertical();
    const step = event.shiftKey ? KEYBOARD_STEP * 3 : KEYBOARD_STEP;

    const emitKeyboardStep = (delta: number) => {
      if (props.onResize) {
        props.onResize(delta);
      } else if (props.onDragMove || props.onDragEnd) {
        props.onDragMove?.({ delta, totalDelta: delta, clientX: 0, clientY: 0 });
        props.onDragEnd?.({ totalDelta: delta, reason: "pointerup", clientX: 0, clientY: 0 });
      }
    };

    if (!vertical && event.key === "ArrowLeft") {
      event.preventDefault();
      emitKeyboardStep(-step);
    } else if (!vertical && event.key === "ArrowRight") {
      event.preventDefault();
      emitKeyboardStep(step);
    } else if (vertical && event.key === "ArrowUp") {
      event.preventDefault();
      emitKeyboardStep(-step);
    } else if (vertical && event.key === "ArrowDown") {
      event.preventDefault();
      emitKeyboardStep(step);
    } else if ((event.key === "Enter" || event.key === "Home") && props.onReset) {
      event.preventDefault();
      props.onReset();
    }
  }

  return (
    <div
      role="separator"
      tabIndex={props.hidden ? -1 : 0}
      aria-orientation={isVertical() ? "horizontal" : "vertical"}
      aria-label={props.ariaLabel ?? (isVertical() ? zh.agResizeHandle : zh.agResizeHandle2)}
      aria-hidden={props.hidden || undefined}
      title={props.onReset ? zh.agResizeHandle3 : zh.agResizeHandle4}
      class={props.class ? `ag-resize-handle ${props.class}` : "ag-resize-handle"}
      classList={{
        horizontal: !isVertical(),
        vertical: isVertical(),
        dragging: dragging(),
        "is-hidden": Boolean(props.hidden),
      }}
      onPointerDown={handlePointerDown}
      onDblClick={() => {
        if (!props.hidden) props.onReset?.();
      }}
      onKeyDown={handleKeyDown}
    />
  );
}
