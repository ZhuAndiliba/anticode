import { createSignal, onCleanup, type JSX } from "solid-js";
import "./ResizeHandle.css";
import { resizeHandleText as zh } from "../locales/zh-CN";

const KEYBOARD_STEP = 16;

export function ResizeHandle(props: {
  direction?: "horizontal" | "vertical";
  onResize: (delta: number) => void;
  onReset?: () => void;
  ariaLabel?: string;
}): JSX.Element {
  const [dragging, setDragging] = createSignal(false);
  let activePointerId: number | null = null;
  let lastPos = 0;
  let prevBodyCursor = "";
  let prevBodyUserSelect = "";
  let bodyLocked = false;

  const isVertical = () => props.direction === "vertical";

  function lockBody(vertical: boolean): void {
    if (bodyLocked || typeof document === "undefined") return;
    prevBodyCursor = document.body.style.cursor;
    prevBodyUserSelect = document.body.style.userSelect;
    document.body.style.cursor = vertical ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    bodyLocked = true;
  }

  function unlockBody(): void {
    if (!bodyLocked || typeof document === "undefined") return;
    document.body.style.cursor = prevBodyCursor;
    document.body.style.userSelect = prevBodyUserSelect;
    bodyLocked = false;
  }

  function finishDrag(target?: HTMLElement): void {
    if (activePointerId !== null && target) {
      try {
        if (target.hasPointerCapture(activePointerId)) {
          target.releasePointerCapture(activePointerId);
        }
      } catch {
        // Ignore if pointer already released.
      }
    }
    activePointerId = null;
    setDragging(false);
    unlockBody();
  }

  onCleanup(() => {
    unlockBody();
  });

  function handlePointerDown(event: PointerEvent & { currentTarget: HTMLDivElement }): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const vertical = isVertical();
    activePointerId = event.pointerId;
    lastPos = vertical ? event.clientY : event.clientX;
    setDragging(true);
    lockBody(vertical);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Fallback gracefully if pointer capture is unavailable.
    }
  }

  function handlePointerMove(event: PointerEvent): void {
    if (activePointerId === null || event.pointerId !== activePointerId) return;
    const pos = isVertical() ? event.clientY : event.clientX;
    const delta = pos - lastPos;
    if (delta !== 0) {
      lastPos = pos;
      props.onResize(delta);
    }
  }

  function handlePointerEnd(event: PointerEvent & { currentTarget: HTMLDivElement }): void {
    if (activePointerId === null || event.pointerId !== activePointerId) return;
    finishDrag(event.currentTarget);
  }

  function handleKeyDown(event: KeyboardEvent): void {
    const vertical = isVertical();
    const step = event.shiftKey ? KEYBOARD_STEP * 3 : KEYBOARD_STEP;

    if (!vertical && event.key === "ArrowLeft") {
      event.preventDefault();
      props.onResize(-step);
    } else if (!vertical && event.key === "ArrowRight") {
      event.preventDefault();
      props.onResize(step);
    } else if (vertical && event.key === "ArrowUp") {
      event.preventDefault();
      props.onResize(-step);
    } else if (vertical && event.key === "ArrowDown") {
      event.preventDefault();
      props.onResize(step);
    } else if ((event.key === "Enter" || event.key === "Home") && props.onReset) {
      event.preventDefault();
      props.onReset();
    }
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={isVertical() ? "horizontal" : "vertical"}
      aria-label={props.ariaLabel ?? (isVertical() ? zh.agResizeHandle : zh.agResizeHandle2)}
      title={props.onReset ? zh.agResizeHandle3 : zh.agResizeHandle4}
      class="ag-resize-handle"
      classList={{
        horizontal: !isVertical(),
        vertical: isVertical(),
        dragging: dragging(),
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onLostPointerCapture={(event) => {
        if (activePointerId !== null) {
          finishDrag(event.currentTarget);
        }
      }}
      onDblClick={() => props.onReset?.()}
      onKeyDown={handleKeyDown}
    />
  );
}
