import { ChevronDown, ChevronUp, Search, X } from "lucide-solid";
import {
  createEffect,
  createSignal,
  onCleanup,
  onMount,
  Show,
  untrack,
  type JSX,
} from "solid-js";
import "./ChatFindBar.css";
import { commonText, chatFindBarText as zh } from "../locales/zh-CN";

export type ChatFindHighlightOptions = {
  caseSensitive?: boolean;
  maxMatches?: number;
};

export type ChatFindHighlightResult = {
  count: number;
  marks: HTMLElement[];
};

export type ChatFindBarProps = {
  open: boolean;
  onClose: () => void;
  onRequestOpen?: () => void;
  onJump?: (target: HTMLElement) => void;
  targetContainer: () => HTMLElement | null | undefined;
  /** Optional reactive value (e.g. message count or text length) to refresh highlights on updates */
  contentVersion?: unknown;
  enableShortcut?: boolean;
  placeholder?: string;
};

const MARK_ATTR = "data-ag-find-mark";
const IGNORE_ATTR = "data-ag-find-ignore";
const DEFAULT_MAX_MATCHES = 500;
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT"]);

export function clearChatFindHighlights(
  container: HTMLElement | null | undefined,
): void {
  if (!container) return;
  const marks = container.querySelectorAll<HTMLElement>(`mark[${MARK_ATTR}="true"]`);
  if (marks.length === 0) return;

  const dirtyParents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    const textNode = document.createTextNode(mark.textContent ?? "");
    parent.replaceChild(textNode, mark);
    dirtyParents.add(parent);
  }
  for (const parent of dirtyParents) {
    parent.normalize();
  }
}

export function highlightChatMatches(
  container: HTMLElement | null | undefined,
  query: string,
  options?: ChatFindHighlightOptions,
): ChatFindHighlightResult {
  clearChatFindHighlights(container);
  if (!container || !query) {
    return { count: 0, marks: [] };
  }

  const caseSensitive = Boolean(options?.caseSensitive);
  const maxMatches = Math.max(1, options?.maxMatches ?? DEFAULT_MAX_MATCHES);
  const needle = caseSensitive ? query : query.toLowerCase();
  const needleLen = query.length;
  if (needleLen === 0) {
    return { count: 0, marks: [] };
  }

  const textNodes: Text[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node.nodeValue;
      if (!text || text.length === 0) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
      if (parent.closest(`[${IGNORE_ATTR}="true"], button, [hidden], [aria-hidden="true"]`)) return NodeFilter.FILTER_REJECT;
      if (parent.closest(`mark[${MARK_ATTR}="true"]`)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let current = walker.nextNode();
  while (current) {
    textNodes.push(current as Text);
    current = walker.nextNode();
  }

  const marks: HTMLElement[] = [];

  for (const node of textNodes) {
    if (marks.length >= maxMatches) break;
    const rawText = node.nodeValue ?? "";
    const haystack = caseSensitive ? rawText : rawText.toLowerCase();
    let searchFrom = 0;
    let firstHit = haystack.indexOf(needle, searchFrom);
    if (firstHit < 0) continue;

    const frag = document.createDocumentFragment();
    while (firstHit >= 0 && marks.length < maxMatches) {
      if (firstHit > searchFrom) {
        frag.appendChild(document.createTextNode(rawText.slice(searchFrom, firstHit)));
      }
      const mark = document.createElement("mark");
      mark.className = "ag-chat-find-mark";
      mark.setAttribute(MARK_ATTR, "true");
      mark.textContent = rawText.slice(firstHit, firstHit + needleLen);
      frag.appendChild(mark);
      marks.push(mark);

      searchFrom = firstHit + needleLen;
      firstHit = haystack.indexOf(needle, searchFrom);
    }

    if (searchFrom < rawText.length) {
      frag.appendChild(document.createTextNode(rawText.slice(searchFrom)));
    }
    node.parentNode?.replaceChild(frag, node);
  }

  return { count: marks.length, marks };
}

export function focusChatFindMatch(
  marks: readonly HTMLElement[],
  activeIndex: number,
  onJump?: (target: HTMLElement) => void,
): HTMLElement | null {
  for (let i = 0; i < marks.length; i += 1) {
    marks[i].classList.toggle("is-current", i === activeIndex);
  }
  const target = activeIndex >= 0 && activeIndex < marks.length ? marks[activeIndex] : null;
  if (target && onJump) onJump(target);
  else if (target && typeof target.scrollIntoView === "function") {
    const reduced =
      typeof document !== "undefined" &&
      document.documentElement.dataset.motionLevel === "reduced";
    target.scrollIntoView({
      behavior: reduced ? "auto" : "smooth",
      block: "center",
      inline: "nearest",
    });
  }
  return target;
}

export function ChatFindBar(props: ChatFindBarProps): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [matchCount, setMatchCount] = createSignal(0);
  const [activeIndex, setActiveIndex] = createSignal(-1);

  let inputRef: HTMLInputElement | undefined;
  let currentMarks: HTMLElement[] = [];

  function runHighlight(preserveIndex: boolean): void {
    const container = props.targetContainer();
    const q = query();
    if (!props.open || !q) {
      clearChatFindHighlights(container);
      currentMarks = [];
      setMatchCount(0);
      setActiveIndex(-1);
      return;
    }

    const prevIdx = untrack(() => activeIndex());
    const result = highlightChatMatches(container, q, {
      caseSensitive: caseSensitive(),
    });
    currentMarks = result.marks;
    setMatchCount(result.count);

    if (result.count === 0) {
      setActiveIndex(-1);
      return;
    }

    const nextIdx =
      preserveIndex && prevIdx >= 0 && prevIdx < result.count ? prevIdx : 0;
    setActiveIndex(nextIdx);
    focusChatFindMatch(currentMarks, nextIdx, preserveIndex && prevIdx >= 0 ? () => {} : props.onJump);
  }

  function stepMatch(delta: 1 | -1): void {
    const total = currentMarks.length;
    if (total === 0) return;
    const prev = activeIndex();
    const next = prev < 0 ? (delta > 0 ? 0 : total - 1) : (prev + delta + total) % total;
    setActiveIndex(next);
    focusChatFindMatch(currentMarks, next, props.onJump);
  }

  function handleClose(): void {
    clearChatFindHighlights(props.targetContainer());
    currentMarks = [];
    setMatchCount(0);
    setActiveIndex(-1);
    props.onClose();
  }

  onMount(() => {
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (props.enableShortcut === false) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        if (props.open) {
          inputRef?.focus();
          inputRef?.select();
        } else {
          props.onRequestOpen?.();
        }
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    onCleanup(() => {
      window.removeEventListener("keydown", handleWindowKeyDown);
      clearChatFindHighlights(props.targetContainer());
    });
  });

  let previousSearch: { query: string; caseSensitive: boolean } | undefined;
  createEffect(() => {
    if (!props.open) {
      clearChatFindHighlights(props.targetContainer());
      currentMarks = [];
      setMatchCount(0);
      setActiveIndex(-1);
      return;
    }

    queueMicrotask(() => {
      inputRef?.focus();
      inputRef?.select();
    });
  });

  createEffect(() => {
    // Track reactive dependencies: open, query, caseSensitive, contentVersion
    const isOpen = props.open;
    const q = query();
    const cs = caseSensitive();
    void props.contentVersion;
    if (!isOpen) {
      previousSearch = undefined;
      return;
    }
    const preserveIndex = previousSearch?.query === q && previousSearch.caseSensitive === cs;
    previousSearch = { query: q, caseSensitive: cs };
    runHighlight(preserveIndex);
  });

  const counterText = () => {
    if (!query()) return "0 / 0";
    if (matchCount() === 0) return zh.counterText;
    return `${activeIndex() + 1} / ${matchCount()}`;
  };

  return (
    <Show when={props.open}>
      <div
        class="ag-chat-find-bar"
        role="search"
        aria-label={zh.ariaLabel}
        data-ag-find-ignore="true"
      >
        <Search size={13} class="ag-chat-find-icon" aria-hidden="true" />
        <input
          ref={(el) => {
            inputRef = el;
          }}
          type="text"
          class="ag-chat-find-input"
          placeholder={props.placeholder ?? zh.agChatFindInput}
          aria-label={zh.ariaLabel2}
          value={query()}
          onInput={(e) => {
            setActiveIndex(0);
            setQuery(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              handleClose();
            } else if (e.key === "Enter") {
              e.preventDefault();
              stepMatch(e.shiftKey ? -1 : 1);
            }
          }}
        />

        <span
          class="ag-chat-find-counter"
          classList={{ "is-empty": query().length > 0 && matchCount() === 0 }}
          aria-live="polite"
        >
          {counterText()}
        </span>

        <button
          type="button"
          class="ag-chat-find-case"
          classList={{ "is-active": caseSensitive() }}
          title={commonText.caseSensitive}
          aria-label={commonText.caseSensitive}
          aria-pressed={caseSensitive()}
          onClick={() => setCaseSensitive((v) => !v)}
        >
          Aa
        </button>

        <span class="ag-chat-find-sep" aria-hidden="true" />

        <button
          type="button"
          class="ag-chat-find-btn"
          title={zh.title2}
          aria-label={zh.ariaLabel3}
          disabled={matchCount() === 0}
          onClick={() => stepMatch(-1)}
        >
          <ChevronUp size={14} />
        </button>

        <button
          type="button"
          class="ag-chat-find-btn"
          title={zh.title3}
          aria-label={zh.ariaLabel4}
          disabled={matchCount() === 0}
          onClick={() => stepMatch(1)}
        >
          <ChevronDown size={14} />
        </button>

        <button
          type="button"
          class="ag-chat-find-btn"
          title={zh.title4}
          aria-label={zh.ariaLabel5}
          onClick={handleClose}
        >
          <X size={14} />
        </button>
      </div>
    </Show>
  );
}
