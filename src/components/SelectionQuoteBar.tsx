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
  placement: "above" | "below";
};

const NON_CONTENT = "button, [role='button'], [aria-hidden='true'], [hidden], .md-message-actions, .message-head, .avatar, .md-code-head, .md-inline-editor, .chat-composer";
const TEXT_BLOCK = "p, li, pre, h1, h2, h3, h4, h5, h6, td, blockquote, .activity-commentary, .activity-tool, .ag-tl-event-detail, .ag-tl-rail-item";

export function selectedTranscriptText(root: HTMLElement, range: Range) {
  if (!root.contains(range.commonAncestorContainer)) return "";
  const endpointMessage = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest(".message");
  if (!endpointMessage(range.startContainer) || !endpointMessage(range.endContainer)) return "";
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  const pieces: string[] = [];
  let lastMessage: Element | null = null;
  let lastBlock: Element | null = null;
  const measure = document.createRange();
  for (let node = walker.currentNode.nodeType === Node.TEXT_NODE ? walker.currentNode : walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    const message = el?.closest(".message");
    if (!el || !message || el.closest(NON_CONTENT) || !range.intersectsNode(node) || getComputedStyle(el).visibility !== "visible") continue;
    const text = node.textContent ?? "";
    const start = range.startContainer === node ? range.startOffset : 0;
    let end = range.endContainer === node ? range.endOffset : text.length;
    if (end <= start) continue;
    measure.setStart(node, start);
    measure.setEnd(node, end);
    if (!measure.getClientRects().length) continue;
    const collapsed = el.closest(".md-code-body.is-collapsed");
    if (collapsed) {
      const bottom = collapsed.getBoundingClientRect().bottom;
      let lo = start;
      let hi = end;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        measure.setStart(node, mid);
        measure.setEnd(node, mid + 1);
        if (measure.getBoundingClientRect().bottom <= bottom + 1) lo = mid + 1;
        else hi = mid;
      }
      end = lo;
    }
    if (end <= start) continue;
    const block = el.closest(TEXT_BLOCK);
    if (lastMessage && lastMessage !== message) pieces.push("\n\n");
    else if (lastBlock && block && lastBlock !== block) pieces.push("\n");
    pieces.push(text.slice(start, end));
    lastMessage = message;
    lastBlock = block;
  }
  return pieces.join("");
}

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
    const range = sel.getRangeAt(0);
    const text = selectedTranscriptText(root, range);
    if (!text.trim()) {
      clearPopover();
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      clearPopover();
      return;
    }
    const barWidth = 176;
    const barHeight = 36;
    const gap = 8;
    const topSafeInset = 44 + 8; // 避让 macOS 44px 红绿灯与顶栏安全区
    const center = rect.left + rect.width / 2;
    const left = Math.max(12, Math.min(center - barWidth / 2, window.innerWidth - barWidth - 12));
    const aboveTop = rect.top - gap;
    if (aboveTop - barHeight >= topSafeInset) {
      setPopover({ text, left: Math.round(left), top: Math.round(aboveTop), placement: "above" });
    } else {
      const maxBelowTop = Math.max(topSafeInset, window.innerHeight - barHeight - 12);
      const belowTop = Math.max(topSafeInset, Math.min(rect.bottom + gap, maxBelowTop));
      setPopover({ text, left: Math.round(left), top: Math.round(belowTop), placement: "below" });
    }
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
    const handleCopy = (event: ClipboardEvent) => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount || !event.clipboardData) return;
      const text = selectedTranscriptText(root, selection.getRangeAt(0));
      if (!text) return;
      event.clipboardData.setData("text/plain", text);
      event.preventDefault();
    };
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".selection-quote-bar")) return;
      clearPopover();
    };

    document.addEventListener("mouseup", scheduleInspect);
    document.addEventListener("keyup", handleKeyUp);
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("copy", handleCopy);
    root.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", handleScroll);

    onCleanup(() => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("mouseup", scheduleInspect);
      document.removeEventListener("keyup", handleKeyUp);
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("copy", handleCopy);
      root.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleScroll);
    });
  });

  function handleAction(kind: "quote" | "btw") {
    const current = popover();
    if (!current) return;
    const text = current.text;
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
            classList={{ "is-below": pos().placement === "below" }}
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
