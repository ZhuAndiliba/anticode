import { CornerDownRight, Quote } from "lucide-solid";
import { Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import "./SelectionQuoteBar.css";
import { selectionQuoteBarText as zh } from "../locales/zh-CN";

export type SelectionQuoteBarProps = {
  container: () => HTMLElement | undefined;
  onQuote: (selectedText: string) => void;
  onAskBtw: (selectedText: string) => void;
};

type SelectionPopover = {
  text: string;
  left: number;
  top: number;
};

export function SelectionQuoteBar(props: SelectionQuoteBarProps): JSX.Element {
  const [popover, setPopover] = createSignal<SelectionPopover | null>(null);

  function clearPopover() {
    setPopover(null);
  }

  function inspectSelection() {
    const root = props.container();
    if (!root || typeof window === "undefined") {
      clearPopover();
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      clearPopover();
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      clearPopover();
      return;
    }
    const range = sel.getRangeAt(0);
    const common = range.commonAncestorContainer;
    const anchorEl = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
    if (!anchorEl || !root.contains(anchorEl)) {
      clearPopover();
      return;
    }
    // Ignore selections inside inputs, textareas, contenteditable boxes, or btw composers
    if (anchorEl.closest("input, textarea, [contenteditable='true'], .btw-composer, .chat-find-bar")) {
      clearPopover();
      return;
    }
    // Only show for actual message content inside the conversation
    if (!anchorEl.closest(".message")) {
      clearPopover();
      return;
    }

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      clearPopover();
      return;
    }
    const barWidth = 176;
    const center = rect.left + rect.width / 2;
    const left = Math.max(12, Math.min(center - barWidth / 2, window.innerWidth - barWidth - 12));
    const top = Math.max(48, rect.top - 8);
    setPopover({ text, left: Math.round(left), top: Math.round(top) });
  }

  createEffect(() => {
    const root = props.container();
    if (!root || typeof window === "undefined") return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleInspect = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(inspectSelection, 30);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearPopover();
        return;
      }
      if (event.shiftKey || event.key === "a" || event.key === "A") {
        scheduleInspect();
      }
    };

    const handleScroll = () => clearPopover();
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".selection-quote-bar")) return;
      clearPopover();
    };

    document.addEventListener("mouseup", scheduleInspect);
    document.addEventListener("keyup", handleKeyUp);
    document.addEventListener("mousedown", handleMouseDown);
    root.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", handleScroll);

    onCleanup(() => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("mouseup", scheduleInspect);
      document.removeEventListener("keyup", handleKeyUp);
      document.removeEventListener("mousedown", handleMouseDown);
      root.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleScroll);
    });
  });

  function handleAction(kind: "quote" | "btw") {
    const current = popover();
    if (!current) return;
    const text = current.text;
    window.getSelection()?.removeAllRanges();
    clearPopover();
    if (kind === "quote") {
      props.onQuote(text);
    } else {
      props.onAskBtw(text);
    }
  }

  return (
    <Show when={popover()}>
      {(pos) => (
        <Portal>
          <div
            class="selection-quote-bar"
            role="toolbar"
            aria-label={zh.ariaLabel}
            style={{
              left: `${pos().left}px`,
              top: `${pos().top}px`,
            }}
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            <button
              type="button"
              class="selection-quote-btn"
              title={zh.title}
              onClick={() => handleAction("quote")}
            >
              <Quote size={12} />
              <span>{zh.span}</span>
            </button>
            <span class="selection-quote-sep" aria-hidden="true" />
            <button
              type="button"
              class="selection-quote-btn is-accent"
              title={zh.title2}
              onClick={() => handleAction("btw")}
            >
              <CornerDownRight size={12} />
              <span>{zh.span2}</span>
            </button>
          </div>
        </Portal>
      )}
    </Show>
  );
}
