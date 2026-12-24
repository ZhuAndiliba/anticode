import { ChevronDown, ChevronUp, Search, X } from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  type JSX,
} from "solid-js";
import "./ChatFindBar.css";
import {
  chatFindActiveIndex,
  chatFindLineSlices,
  chatFindLiteral,
  chatFindMatchSlices,
  type ChatFindHitAnchor,
  type ChatFindTextSlice,
} from "../lib/chatFindText";
import { commonText, chatFindBarText as zh } from "../locales/zh-CN";
import { matchesShortcutCombo } from "../lib/hotkeys";

export type ChatFindHighlightOptions = {
  caseSensitive?: boolean;
  maxMatches?: number;
};

export type ChatFindHighlightResult = {
  count: number;
  marks: HTMLElement[];
};

export type ChatFindVirtualMessage = {
  index: number;
  text: string;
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
  /** Virtualized feed mode: full message text model for accurate cross-turn counts & indexing */
  virtualMessages?: readonly ChatFindVirtualMessage[];
  /** Called when navigating to an unmounted turn so the host virtualizer mounts & scrolls to it */
  onEnsureTurnMounted?: (turnIndex: number) => void;
  /** Called with the active hit's turn index to pin it in the virtualizer, or null when cleared/closed */
  onActiveTurnChange?: (turnIndex: number | null) => void;
};

const MARK_ATTR = "data-ag-find-mark";
const MARK_SELECTOR = `mark[${MARK_ATTR}="true"]`;
const DEFAULT_MAX_MATCHES = 500;
const VIRTUAL_MAX_MATCHES = 5000;
const MAX_MOUNT_WAIT_FRAMES = 8;
const SKIP_SELECTOR = [
  '[data-ag-find-ignore="true"]', '[hidden]', '[aria-hidden="true"]',
  'button', 'script', 'style', 'noscript', 'textarea', 'input', 'select',
  'br', 'hr', 'img', 'svg', '.md-inline-editor',
].join(",");
const BLOCK_SELECTOR = "[data-reading-id], article, .md-message, p, pre, li, blockquote, td, th, h1, h2, h3, h4, h5, h6";
const CODE_PREVIEW_SELECTOR = ".md-code-body.is-collapsed";
const FOLD_CLASSES = ["is-collapsed", "is-expanded", "is-open"];
const enum FindElementState { Inline = 0, Boundary = 1, Preview = 2, Skip = 4 }

type HitAnchor = ChatFindHitAnchor<Element, Text>;
type TextPart = ChatFindTextSlice & { node: Text };
type HighlightSlice = ChatFindTextSlice & { mark: HTMLElement };
type VirtualFindHit = {
  turnIndex: number;
  matchIndexInTurn: number;
};
const matchFragments = new WeakMap<HTMLElement, HTMLElement[]>();
const restoreTextNode = new WeakMap<HTMLElement, () => void>();

export function clearChatFindHighlights(
  container: HTMLElement | null | undefined,
): void {
  if (!container) return;
  const restores = new Set<() => void>();
  for (const mark of container.querySelectorAll<HTMLElement>(MARK_SELECTOR)) {
    const restore = restoreTextNode.get(mark);
    if (restore) restores.add(restore);
  }
  for (const restore of restores) restore();
}

function isHidden(style: CSSStyleDeclaration): boolean {
  return style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" ||
    style.opacity === "0" || style.contentVisibility === "hidden";
}

function findElementState(el: Element): FindElementState {
  if (el.matches(SKIP_SELECTOR)) return FindElementState.Skip;
  const style = getComputedStyle(el);
  if (isHidden(style)) return FindElementState.Skip;
  const boundary = el.matches(BLOCK_SELECTOR) || (style.display !== "inline" && style.display !== "contents");
  return (boundary ? FindElementState.Boundary : FindElementState.Inline) |
    (el.matches(CODE_PREVIEW_SELECTOR) ? FindElementState.Preview : 0);
}

function affectsChatFind(record: MutationRecord, container: HTMLElement, states: WeakMap<Element, FindElementState>): boolean {
  const { target, type, attributeName, oldValue } = record;
  const el = target.nodeType === Node.ELEMENT_NODE ? target as Element : target.parentElement;
  if (!el || !container.contains(el) || el.closest(MARK_SELECTOR)) return false;

  if (type !== "attributes") {
    if (el.closest(SKIP_SELECTOR)) return false;
    if (type === "characterData") return target.nodeType === Node.TEXT_NODE && Boolean(target.textContent || oldValue);
    // Even a text-free element (e.g. <br>) can split an inline match.
    return [record.addedNodes, record.removedNodes].some((nodes) => Array.from(nodes).some((node) =>
      node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.TEXT_NODE));
  }

  // A change to an ignore/visibility attribute matters on the boundary itself,
  // not on descendants of an already ignored subtree (buttons, SVG, etc.).
  if (!attributeName || el.parentElement?.closest(SKIP_SELECTOR) || el.getAttribute(attributeName) === oldValue) return false;
  const before = states.get(el);
  const after = findElementState(el);
  if (before === undefined) return after !== FindElementState.Skip;
  if (before !== after) return true;
  if (after === FindElementState.Skip) return false;
  if (attributeName === "open" || attributeName === "data-reading-id" || attributeName === "data-turn-index") return true;
  if (attributeName === "class") {
    const oldClasses = (oldValue ?? "").split(/\s+/);
    return FOLD_CLASSES.some((name) => oldClasses.includes(name) !== el.classList.contains(name));
  }
  // Inline layout changes can affect which lines fit in a clipped code preview.
  return attributeName === "style" && Boolean(el.closest(CODE_PREVIEW_SELECTOR) || el.querySelector(CODE_PREVIEW_SELECTOR));
}

function hasChatSelection(container: HTMLElement): boolean {
  const selection = container.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed) return false;
  for (let i = 0; i < selection.rangeCount; i += 1) {
    if (selection.getRangeAt(i).intersectsNode(container)) return true;
  }
  return false;
}

export function highlightChatMatches(
  container: HTMLElement | null | undefined,
  query: string,
  options?: ChatFindHighlightOptions,
): ChatFindHighlightResult {
  const { count, marks } = scanChatFindMatches(container, query, options);
  return { count, marks };
}

function scanChatFindMatches(
  container: HTMLElement | null | undefined,
  query: string,
  options?: ChatFindHighlightOptions,
  states?: WeakMap<Element, FindElementState>,
): ChatFindHighlightResult & { anchors: HitAnchor[] } {
  clearChatFindHighlights(container);
  const marks: HTMLElement[] = [];
  const anchors: HitAnchor[] = [];
  if (!container || !query) return { count: 0, marks, anchors };
  for (let el: Element | null = container; el; el = el.parentElement) {
    const state = findElementState(el);
    if (el === container) states?.set(el, state);
    if (state === FindElementState.Skip) return { count: 0, marks, anchors };
  }

  const root = container;
  const doc = root.ownerDocument;
  const literal = chatFindLiteral(query, Boolean(options?.caseSensitive));
  const maxMatches = Math.max(1, options?.maxMatches ?? DEFAULT_MAX_MATCHES);
  const highlights = new Map<Text, HighlightSlice[]>();
  let parts: TextPart[] = [];
  let preview: { top: number; bottom: number; range: Range; exhausted: boolean } | undefined;
  const canContinue = () => marks.length < maxMatches && !preview?.exhausted;
  function flushLine() {
    if (parts.length === 0) return;
    const line = parts;
    parts = [];
    if (!canContinue()) return;
    if (preview) {
      // The code preview clips pixels, not DOM nodes. Read its actual viewport
      // and stop at the first clipped line; code is laid out in line order.
      const first = line[0];
      const last = line[line.length - 1];
      const { range } = preview;
      range.setStart(first.node, first.start);
      range.setEnd(last.node, last.end);
      const rect = range.getBoundingClientRect();
      preview.exhausted = rect.bottom > preview.bottom;
      if (preview.exhausted || rect.top < preview.top) return;
    }
    const text = line.map(({ node, start, end }) => node.data.slice(start, end));
    let lineText: string | undefined;
    const partColumns = [0];
    for (const hit of chatFindMatchSlices(text, literal)) {
      const first = hit[0];
      const { node: source, start: partStart } = line[first.part];
      const scope = source.parentElement?.closest("[data-reading-id], article") ?? root;
      for (let i = partColumns.length; i <= first.part; i += 1) {
        partColumns.push(partColumns[i - 1] + text[i - 1].length);
      }
      anchors.push({
        scope,
        scopeId: scope.getAttribute("data-reading-id") ?? undefined,
        source,
        sourceText: source.data,
        start: partStart + first.start,
        end: partStart + first.end,
        line: lineText ??= text.join(""),
        column: partColumns[first.part] + first.start,
      });
      const group: HTMLElement[] = [];
      for (const slice of hit) {
        const part = line[slice.part];
        const mark = doc.createElement("mark");
        mark.className = "ag-chat-find-mark";
        mark.setAttribute(MARK_ATTR, "true");
        const start = part.start + slice.start;
        const end = part.start + slice.end;
        mark.textContent = part.node.data.slice(start, end);
        const spans = highlights.get(part.node);
        if (spans) spans.push({ start, end, mark });
        else highlights.set(part.node, [{ start, end, mark }]);
        group.push(mark);
      }
      matchFragments.set(group[0], group);
      marks.push(group[0]);
      if (marks.length >= maxMatches) break;
    }
  }

  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node as Text;
      for (const { start, end } of chatFindLineSlices(text.data)) {
        if (start < end) parts.push({ node: text, start, end });
        if (end < text.length) flushLine();
        if (!canContinue()) break;
      }
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as HTMLElement;
      const state = findElementState(el);
      states?.set(el, state);
      if (state === FindElementState.Skip) {
        flushLine();
        return;
      }
      const boundary = Boolean(state & FindElementState.Boundary);
      if (boundary) flushLine();
      const priorPreview = preview;
      if (state & FindElementState.Preview) {
        const box = el.getBoundingClientRect();
        preview = { top: box.top, bottom: box.top + el.clientTop + el.clientHeight, range: doc.createRange(), exhausted: false };
      }
      for (let child = el.firstChild; child && canContinue(); child = child.nextSibling) visit(child);
      if (boundary) flushLine();
      preview = priorPreview;
    }
  }

  visit(root);
  flushLine();
  // Do not change layout while measuring/traversing the rendered text.
  for (const [node, spans] of highlights) {
    const rawText = node.data;
    const fragment = doc.createDocumentFragment();
    let offset = 0;
    for (const { start, end, mark } of spans) {
      if (offset < start) fragment.append(rawText.slice(offset, start));
      fragment.append(mark);
      offset = end;
    }
    if (offset < rawText.length) fragment.append(rawText.slice(offset));
    const inserted = Array.from(fragment.childNodes);
    // Preserve the Solid-owned text node as an empty anchor so reconciliation
    // can still update/remove it without keeping our decorated text around.
    node.after(fragment);
    node.data = "";
    const restore = () => {
      if (node.data === "") node.data = rawText;
      for (const child of inserted) child.parentNode?.removeChild(child);
    };
    for (const { mark } of spans) restoreTextNode.set(mark, restore);
  }
  return { count: marks.length, marks, anchors };
}

export function focusChatFindMatch(
  marks: readonly HTMLElement[],
  activeIndex: number,
  onJump?: (target: HTMLElement) => void,
): HTMLElement | null {
  for (let i = 0; i < marks.length; i += 1) {
    for (const fragment of matchFragments.get(marks[i]) ?? [marks[i]]) {
      fragment.classList.toggle("is-current", i === activeIndex);
    }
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

function toggleMarkCurrent(mark: HTMLElement | null | undefined, isCurrent: boolean): void {
  if (!mark) return;
  for (const fragment of matchFragments.get(mark) ?? [mark]) {
    fragment.classList.toggle("is-current", isCurrent);
  }
}

function collectVirtualFindHits(
  messages: readonly ChatFindVirtualMessage[],
  query: string,
  caseSensitive: boolean,
  maxMatches: number,
): { hits: VirtualFindHit[]; matchedTurns: Set<number> } {
  const hits: VirtualFindHit[] = [];
  const matchedTurns = new Set<number>();
  if (!query || messages.length === 0) return { hits, matchedTurns };
  const literal = chatFindLiteral(query, caseSensitive);
  for (let i = 0; i < messages.length && hits.length < maxMatches; i += 1) {
    const msg = messages[i];
    if (!msg.text) continue;
    let matchIndexInTurn = 0;
    for (const { start, end } of chatFindLineSlices(msg.text)) {
      if (start >= end) continue;
      const line = msg.text.slice(start, end);
      for (const _hit of chatFindMatchSlices([line], literal)) {
        hits.push({ turnIndex: msg.index, matchIndexInTurn });
        matchedTurns.add(msg.index);
        matchIndexInTurn += 1;
        if (hits.length >= maxMatches) break;
      }
      if (hits.length >= maxMatches) break;
    }
  }
  return { hits, matchedTurns };
}

function resolveVirtualActiveIndex(
  previous: readonly VirtualFindHit[],
  current: readonly VirtualFindHit[],
  previousIndex: number,
): number {
  if (current.length === 0) return -1;
  const prevHit = previous[previousIndex];
  if (!prevHit) return 0;
  const exact = current.findIndex(
    (hit) => hit.turnIndex === prevHit.turnIndex && hit.matchIndexInTurn === prevHit.matchIndexInTurn,
  );
  if (exact >= 0) return exact;
  return Math.min(previousIndex, current.length - 1);
}

function findMountedTurnElement(container: HTMLElement, turnIndex: number): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-turn-index="${turnIndex}"]`);
}

export function ChatFindBar(props: ChatFindBarProps): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [matchCount, setMatchCount] = createSignal(0);
  const [activeIndex, setActiveIndex] = createSignal(-1);
  const isVirtualMode = createMemo(() => props.virtualMessages !== undefined);

  let inputRef: HTMLInputElement | undefined;
  let markedContainer: HTMLElement | undefined;
  let currentMarks: HTMLElement[] = [];
  let requestRefresh: (() => void) | undefined;
  let refreshVirtualModel: (() => void) | undefined;
  let activeStepHandler: ((delta: 1 | -1) => void) | undefined;
  let lastReportedTurn: number | null = null;

  function emitActiveTurnChange(turnIndex: number | null): void {
    if (lastReportedTurn === turnIndex) return;
    lastReportedTurn = turnIndex;
    untrack(() => props.onActiveTurnChange)?.(turnIndex);
  }

  function resetHighlights(): void {
    clearChatFindHighlights(markedContainer);
    markedContainer = undefined;
    currentMarks = [];
    activeStepHandler = undefined;
    refreshVirtualModel = undefined;
    setMatchCount(0);
    setActiveIndex(-1);
    emitActiveTurnChange(null);
  }

  function stepMatch(delta: 1 | -1): void {
    if (activeStepHandler) {
      activeStepHandler(delta);
      return;
    }
    const total = currentMarks.length;
    if (total === 0) return;
    const prev = activeIndex();
    const next = prev < 0 ? (delta > 0 ? 0 : total - 1) : (prev + delta + total) % total;
    setActiveIndex(next);
    focusChatFindMatch(currentMarks, next, props.onJump);
  }

  function handleClose(): void {
    resetHighlights();
    props.onClose();
  }

  onMount(() => {
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (props.enableShortcut === false) return;
      if (matchesShortcutCombo(event, "Mod+F")) {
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
    onCleanup(() => window.removeEventListener("keydown", handleWindowKeyDown));
  });
  onCleanup(() => {
    clearChatFindHighlights(markedContainer);
    emitActiveTurnChange(null);
  });

  createEffect(() => {
    if (!props.open) return;

    queueMicrotask(() => {
      inputRef?.focus();
      inputRef?.select();
    });
  });

  createEffect(() => {
    const isOpen = props.open;
    const container = props.targetContainer();
    const q = query();
    const cs = caseSensitive();
    const virtualMode = isVirtualMode();
    if (!isOpen || !container || !q) {
      if (isOpen && container && container !== markedContainer) clearChatFindHighlights(container);
      resetHighlights();
      return;
    }
    if (markedContainer && markedContainer !== container) clearChatFindHighlights(markedContainer);
    markedContainer = container;

    const root = container;
    const doc = root.ownerDocument;
    const view = doc.defaultView ?? window;
    let states = new WeakMap<Element, FindElementState>();
    let dirty = false;
    let frame: number | undefined;

    if (!virtualMode) {
      emitActiveTurnChange(null);
      activeStepHandler = undefined;
      refreshVirtualModel = undefined;
      let anchors: HitAnchor[] = [];

      function runHighlight(passive: boolean) {
        states = new WeakMap();
        const result = scanChatFindMatches(root, q, { caseSensitive: cs }, states);
        observer.takeRecords(); // The scan consumed prior edits; don't observe its own mark writes.
        const next = passive ? chatFindActiveIndex(anchors, result.anchors, untrack(activeIndex)) : result.count ? 0 : -1;
        anchors = result.anchors;
        currentMarks = result.marks;
        setMatchCount(result.count);
        setActiveIndex(next);
        // A background refresh can find a new first hit, but must not move the reader.
        focusChatFindMatch(currentMarks, next, passive ? () => {} : untrack(() => props.onJump));
      }

      function scheduleRefresh() {
        if (!dirty || frame !== undefined || hasChatSelection(root)) return;
        frame = view.requestAnimationFrame(() => {
          frame = undefined;
          // Replacing decorated text moves native range endpoints; let copy/quote
          // keep using the live selection until the user or renderer clears it.
          if (hasChatSelection(root)) return;
          dirty = false;
          runHighlight(true);
        });
      }

      requestRefresh = () => {
        dirty = true;
        scheduleRefresh();
      };
      const observer = new MutationObserver((records) => {
        if (!dirty && records.some((record) => affectsChatFind(record, container, states))) requestRefresh?.();
      });
      observer.observe(container, {
        subtree: true,
        childList: true,
        characterData: true,
        characterDataOldValue: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ["class", "style", "hidden", "aria-hidden", "data-ag-find-ignore", "open", "data-reading-id", "data-turn-index"],
      });
      doc.addEventListener("selectionchange", scheduleRefresh);
      onCleanup(() => {
        requestRefresh = undefined;
        observer.disconnect();
        doc.removeEventListener("selectionchange", scheduleRefresh);
        if (frame !== undefined) view.cancelAnimationFrame(frame);
      });
      runHighlight(false);
      return;
    }

    // Virtual-aware hybrid find mode:
    // Full counts/index table come from virtualMessages; DOM <mark> highlights are
    // scoped strictly to currently mounted [data-turn-index] elements.
    currentMarks = [];
    let virtualHits: VirtualFindHit[] = [];
    let matchedTurns = new Set<number>();
    const mountedMarksByTurn = new Map<number, HTMLElement[]>();
    let activeMark: HTMLElement | null = null;
    let jumpToken = 0;
    let pendingJumpFrame: number | undefined;
    let pendingJumpTurn: number | null = null;
    let pendingJumpHit: VirtualFindHit | null = null;

    function cancelPendingJump() {
      jumpToken += 1;
      pendingJumpTurn = null;
      pendingJumpHit = null;
      if (pendingJumpFrame !== undefined) {
        view.cancelAnimationFrame(pendingJumpFrame);
        pendingJumpFrame = undefined;
      }
    }

    function clearCurrentMark() {
      if (activeMark) {
        toggleMarkCurrent(activeMark, false);
        activeMark = null;
      }
    }

    function resolveMarkForHit(hit: VirtualFindHit): HTMLElement | null {
      const turnMarks = mountedMarksByTurn.get(hit.turnIndex);
      if (!turnMarks || turnMarks.length === 0) return null;
      const idx = Math.min(hit.matchIndexInTurn, turnMarks.length - 1);
      const mark = turnMarks[idx];
      return mark && mark.isConnected ? mark : null;
    }

    function syncCurrentMarkOnly() {
      clearCurrentMark();
      const idx = untrack(activeIndex);
      const hit = idx >= 0 ? virtualHits[idx] : undefined;
      if (!hit) return;
      const mark = resolveMarkForHit(hit);
      if (mark) {
        toggleMarkCurrent(mark, true);
        activeMark = mark;
      }
    }

    function scanMountedTurns(): boolean {
      if (hasChatSelection(root)) return false;
      clearChatFindHighlights(root);
      mountedMarksByTurn.clear();
      activeMark = null;
      states = new WeakMap();
      if (matchedTurns.size > 0) {
        const turnNodes = root.querySelectorAll<HTMLElement>("[data-turn-index]");
        for (let i = 0; i < turnNodes.length; i += 1) {
          const turnEl = turnNodes[i];
          const rawTurnIndex = turnEl.dataset.turnIndex;
          if (!rawTurnIndex) continue;
          const turnIndex = Number(rawTurnIndex);
          if (!Number.isInteger(turnIndex) || !matchedTurns.has(turnIndex)) continue;
          const result = scanChatFindMatches(turnEl, q, { caseSensitive: cs }, states);
          if (result.marks.length > 0) mountedMarksByTurn.set(turnIndex, result.marks);
        }
      }
      observer.takeRecords();
      syncCurrentMarkOnly();
      return true;
    }

    function ensureTurnHighlighted(turnEl: HTMLElement, turnIndex: number): HTMLElement[] {
      const existing = mountedMarksByTurn.get(turnIndex);
      if (existing && existing.length > 0 && existing[0].isConnected && turnEl.contains(existing[0])) {
        return existing;
      }
      if (hasChatSelection(root)) {
        return existing && existing[0]?.isConnected ? existing : [];
      }
      const result = scanChatFindMatches(turnEl, q, { caseSensitive: cs }, states);
      observer.takeRecords();
      if (result.marks.length > 0) mountedMarksByTurn.set(turnIndex, result.marks);
      else mountedMarksByTurn.delete(turnIndex);
      return result.marks;
    }

    function focusMountedTurn(turnEl: HTMLElement, hit: VirtualFindHit) {
      const turnMarks = ensureTurnHighlighted(turnEl, hit.turnIndex);
      clearCurrentMark();
      const onJump = untrack(() => props.onJump);
      if (turnMarks.length > 0) {
        const targetIdx = Math.min(hit.matchIndexInTurn, turnMarks.length - 1);
        activeMark = focusChatFindMatch(turnMarks, targetIdx, onJump);
      } else if (onJump) {
        onJump(turnEl);
      }
    }

    function activateVirtualHit(nextIndex: number, shouldScroll: boolean) {
      if (nextIndex < 0 || nextIndex >= virtualHits.length) {
        cancelPendingJump();
        setActiveIndex(-1);
        clearCurrentMark();
        emitActiveTurnChange(null);
        return;
      }
      const hit = virtualHits[nextIndex];
      setActiveIndex(nextIndex);
      emitActiveTurnChange(hit.turnIndex);
      if (!shouldScroll) {
        if (pendingJumpFrame !== undefined && hit.turnIndex === pendingJumpTurn) {
          pendingJumpHit = hit;
        } else {
          cancelPendingJump();
        }
        syncCurrentMarkOnly();
        return;
      }

      cancelPendingJump();
      const token = jumpToken;
      const existingEl = findMountedTurnElement(root, hit.turnIndex);
      if (existingEl) {
        focusMountedTurn(existingEl, hit);
        return;
      }

      pendingJumpTurn = hit.turnIndex;
      pendingJumpHit = hit;
      untrack(() => props.onEnsureTurnMounted)?.(hit.turnIndex);

      const waitForMount = (remaining: number) => {
        if (token !== jumpToken) return;
        const mountedEl = findMountedTurnElement(root, hit.turnIndex);
        if (mountedEl) {
          const targetHit = pendingJumpHit ?? hit;
          pendingJumpFrame = undefined;
          pendingJumpTurn = null;
          pendingJumpHit = null;
          focusMountedTurn(mountedEl, targetHit);
          return;
        }
        if (remaining <= 0) {
          pendingJumpFrame = undefined;
          pendingJumpTurn = null;
          pendingJumpHit = null;
          return;
        }
        pendingJumpFrame = view.requestAnimationFrame(() => waitForMount(remaining - 1));
      };
      pendingJumpFrame = view.requestAnimationFrame(() => waitForMount(MAX_MOUNT_WAIT_FRAMES));
    }

    function scheduleMountedRefresh() {
      if (!dirty || frame !== undefined || hasChatSelection(root)) return;
      frame = view.requestAnimationFrame(() => {
        frame = undefined;
        if (hasChatSelection(root)) return;
        dirty = false;
        scanMountedTurns();
      });
    }

    function syncVirtualModel(passive: boolean) {
      const messages = untrack(() => props.virtualMessages) ?? [];
      const prevHits = virtualHits;
      const { hits, matchedTurns: nextTurns } = collectVirtualFindHits(messages, q, cs, VIRTUAL_MAX_MATCHES);
      virtualHits = hits;
      matchedTurns = nextTurns;
      setMatchCount(hits.length);
      const nextIdx = passive
        ? resolveVirtualActiveIndex(prevHits, hits, untrack(activeIndex))
        : hits.length > 0 ? 0 : -1;

      if (!passive) {
        scanMountedTurns();
        activateVirtualHit(nextIdx, true);
        return;
      }
      activateVirtualHit(nextIdx, false);
      requestRefresh?.();
    }

    requestRefresh = () => {
      dirty = true;
      scheduleMountedRefresh();
    };
    refreshVirtualModel = () => syncVirtualModel(true);
    activeStepHandler = (delta: 1 | -1) => {
      const total = virtualHits.length;
      if (total === 0) return;
      const prev = untrack(activeIndex);
      const next = prev < 0 ? (delta > 0 ? 0 : total - 1) : (prev + delta + total) % total;
      activateVirtualHit(next, true);
    };

    const observer = new MutationObserver((records) => {
      if (!dirty && records.some((record) => affectsChatFind(record, container, states))) requestRefresh?.();
    });
    observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      characterDataOldValue: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ["class", "style", "hidden", "aria-hidden", "data-ag-find-ignore", "open", "data-reading-id", "data-turn-index"],
    });
    doc.addEventListener("selectionchange", scheduleMountedRefresh);
    onCleanup(() => {
      cancelPendingJump();
      requestRefresh = undefined;
      refreshVirtualModel = undefined;
      activeStepHandler = undefined;
      observer.disconnect();
      doc.removeEventListener("selectionchange", scheduleMountedRefresh);
      if (frame !== undefined) view.cancelAnimationFrame(frame);
    });
    syncVirtualModel(false);
  });

  // Refresh virtual match index passively when streaming updates virtualMessages
  createEffect(on(() => props.virtualMessages, () => refreshVirtualModel?.(), { defer: true }));

  // Keep the existing caller's version signal, but batch it with rendered DOM
  // edits and leave the observer subscribed across streaming updates.
  createEffect(on(() => props.contentVersion, () => requestRefresh?.(), { defer: true }));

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
