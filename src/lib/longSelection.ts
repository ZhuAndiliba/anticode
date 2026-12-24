/**
 * Framework-agnostic cross-virtual-row selection, copy assembly, and ⌘A/Ctrl+A
 * select-all controller for AntiCode's virtualized conversation feed.
 *
 * Pure algorithms (zero DOM dependency):
 * - computePinnedRangeFromSelection
 * - areAllIndexesMounted
 * - assembleCrossVirtualCopyText
 * - shouldHandleSelectAllShortcut
 * - extractMessagePlainText
 *
 * DOM controller:
 * - attachLongSelection
 */

export const DEFAULT_TURN_INDEX_ATTR = "data-turn-index";

const TOP_LAYER_DIALOG_SELECTOR = "dialog[open]";
const MODAL_DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"]';
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]';
const INTERACTIVE_POINTER_SELECTOR =
  'button, a, input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]';

export type PinnedRangeResult = {
  start: number;
  end: number;
  pinned: number[];
};

export type AssembleCrossVirtualCopyInput = {
  start: number;
  end: number;
  startEdgeText: string;
  endEdgeText: string;
  getMiddlePlainText: (index: number) => string;
  /**
   * Optional set of currently mounted turn indexes. When provided and every
   * index in [start, end] is mounted, returns `null` to let the browser perform
   * native rich-text copy.
   */
  mountedIndexes?: ReadonlySet<number> | null;
};

export type SelectAllShortcutContext = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  isComposing: boolean;
  lastPointerInHistory: boolean;
  focusInEditable: boolean;
  hasOpenModal: boolean;
  totalCount: number;
  /** Optional platform hint: 'macos' requires Cmd+A, 'other' requires Ctrl+A, 'any' accepts either. */
  platform?: "macos" | "other" | "any";
};

export type MessageSegmentLike =
  | {
      kind?: string;
      text?: string | null;
      label?: string | null;
      detail?: string | null;
      summary?: string | null;
      items?: readonly string[] | null;
      title?: string | null;
      output?: string | null;
    }
  | string
  | null
  | undefined;

export type MessageTextLike =
  | string
  | {
      text?: string | null;
      segments?: readonly MessageSegmentLike[] | null;
    };

function normalizeClampedIndex(value: number | null | undefined, maxIndex: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const int = Math.trunc(value);
  if (int < 0) return 0;
  if (int > maxIndex) return maxIndex;
  return int;
}

/**
 * Given the selection's anchor and focus turn indexes (either may be null if
 * outside the list) and the total turn count, computes the normalized
 * `[start, end]` range and the minimal deduplicated set of endpoint indexes
 * (`[start]` or `[start, end]`) that must stay pinned in the DOM so the browser
 * does not drop the selection while scrolling.
 */
export function computePinnedRangeFromSelection(
  anchorIndex: number | null,
  focusIndex: number | null,
  totalCount: number,
): PinnedRangeResult | null {
  if (!Number.isFinite(totalCount) || totalCount <= 0) return null;
  const count = Math.floor(totalCount);
  if (count <= 0) return null;
  const maxIndex = count - 1;

  const anchor = normalizeClampedIndex(anchorIndex, maxIndex);
  const focus = normalizeClampedIndex(focusIndex, maxIndex);
  if (anchor === null && focus === null) return null;

  const a = anchor ?? focus!;
  const f = focus ?? anchor!;
  const start = Math.min(a, f);
  const end = Math.max(a, f);
  const pinned = start === end ? [start] : [start, end];

  return { start, end, pinned };
}

/**
 * Returns true iff every integer turn index in `[start, end]` is present in
 * `mountedIndexes`.
 */
export function areAllIndexesMounted(
  start: number,
  end: number,
  mountedIndexes: ReadonlySet<number>,
): boolean {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  const lo = Math.min(Math.trunc(start), Math.trunc(end));
  const hi = Math.max(Math.trunc(start), Math.trunc(end));
  for (let i = lo; i <= hi; i++) {
    if (!mountedIndexes.has(i)) return false;
  }
  return true;
}

/**
 * Assembles plain text for a cross-virtual-row copy operation.
 *
 * Returns `null` when the selection stays within a single turn (`start === end`)
 * or when `mountedIndexes` is provided and all turns in `[start, end]` are
 * mounted — signaling the caller to allow the browser's native rich-text copy.
 *
 * Otherwise stitches `startEdgeText`, every non-empty middle turn's plain text
 * from `getMiddlePlainText(i)`, and `endEdgeText`, separated by `\n\n`.
 */
export function assembleCrossVirtualCopyText(
  input: AssembleCrossVirtualCopyInput,
): string | null {
  const { start, end, getMiddlePlainText, mountedIndexes } = input;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;

  const rawStart = Math.trunc(start);
  const rawEnd = Math.trunc(end);
  if (rawStart === rawEnd) return null;

  const reversed = rawStart > rawEnd;
  const lo = reversed ? rawEnd : rawStart;
  const hi = reversed ? rawStart : rawEnd;

  if (mountedIndexes && areAllIndexesMounted(lo, hi, mountedIndexes)) {
    return null;
  }

  const startEdgeText = reversed ? input.endEdgeText : input.startEdgeText;
  const endEdgeText = reversed ? input.startEdgeText : input.endEdgeText;

  const parts: string[] = [];
  const startTrimmed = startEdgeText.trim();
  if (startTrimmed) parts.push(startTrimmed);

  for (let i = lo + 1; i < hi; i++) {
    const middleText = getMiddlePlainText(i).trim();
    if (middleText) parts.push(middleText);
  }

  const endTrimmed = endEdgeText.trim();
  if (endTrimmed) parts.push(endTrimmed);

  return parts.join("\n\n");
}

/**
 * Decides whether a keydown event should be intercepted as history-scoped
 * Select All (`Cmd+A` on macOS or `Ctrl+A` elsewhere).
 */
export function shouldHandleSelectAllShortcut(ctx: SelectAllShortcutContext): boolean {
  if (ctx.defaultPrevented || ctx.isComposing) return false;
  if (ctx.altKey || ctx.shiftKey) return false;
  if (typeof ctx.key !== "string" || ctx.key.toLowerCase() !== "a") return false;

  const platform = ctx.platform ?? "any";
  if (platform === "macos") {
    if (!ctx.metaKey || ctx.ctrlKey) return false;
  } else if (platform === "other") {
    if (!ctx.ctrlKey || ctx.metaKey) return false;
  } else {
    // Accept either Cmd+A or Ctrl+A, rejecting neither or both simultaneously.
    if (ctx.metaKey === ctx.ctrlKey) return false;
  }

  if (!ctx.lastPointerInHistory) return false;
  if (ctx.focusInEditable) return false;
  if (ctx.hasOpenModal) return false;
  if (!Number.isFinite(ctx.totalCount) || ctx.totalCount <= 0) return false;

  return true;
}

/**
 * Extracts copy-ready plain text from an AntiCode message model.
 *
 * When `segments` contains text segments (`kind === "text"`, string segments,
 * or untyped `{ text }` segments), joins those trimmed non-empty parts with
 * `\n\n` so tool/event/thinking metadata is not duplicated or noisy. Falls back
 * to `msg.text` when no segment text is present.
 */
export function extractMessagePlainText(msg: MessageTextLike | null | undefined): string {
  if (msg == null) return "";
  if (typeof msg === "string") return msg.trim();

  if (Array.isArray(msg.segments) && msg.segments.length > 0) {
    const parts: string[] = [];
    for (const seg of msg.segments) {
      if (seg == null) continue;
      if (typeof seg === "string") {
        const trimmed = seg.trim();
        if (trimmed) parts.push(trimmed);
        continue;
      }
      if (typeof seg === "object") {
        const isTextSegment = seg.kind === undefined || seg.kind === "text";
        if (isTextSegment && typeof seg.text === "string") {
          const trimmed = seg.text.trim();
          if (trimmed) parts.push(trimmed);
        }
      }
    }
    if (parts.length > 0) {
      return parts.join("\n\n");
    }
  }

  if (typeof msg.text === "string") {
    return msg.text.trim();
  }

  return "";
}

// ---------------------------------------------------------------------------
// DOM Controller
// ---------------------------------------------------------------------------

export type NodeLike = {
  parentElement?: ElementLike | null;
  childNodes?: { length: number };
};

export type ElementLike = NodeLike & {
  isConnected?: boolean;
  isContentEditable?: boolean;
  innerText?: string;
  textContent?: string | null;
  style?: { cssText: string };
  contains: (node: unknown) => boolean;
  closest?: (selector: string) => ElementLike | null;
  getAttribute?: (name: string) => string | null;
  querySelector?: (selector: string) => ElementLike | null;
  querySelectorAll?: (selector: string) => ArrayLike<ElementLike>;
  append?: (...nodes: unknown[]) => void;
  remove?: () => void;
  blur?: () => void;
};

export type RangeLike = {
  startContainer: unknown;
  startOffset: number;
  endContainer: unknown;
  endOffset: number;
  setStart: (node: unknown, offset: number) => void;
  setEnd: (node: unknown, offset: number) => void;
  cloneContents?: () => unknown;
  toString?: () => string;
};

export type SelectionLike = {
  isCollapsed: boolean;
  anchorNode: unknown;
  focusNode: unknown;
  rangeCount: number;
  getRangeAt: (index: number) => RangeLike;
  removeAllRanges: () => void;
  addRange: (range: RangeLike) => void;
};

export type ClipboardEventLike = {
  clipboardData?: {
    setData: (format: string, data: string) => void;
  } | null;
  preventDefault: () => void;
};

export type KeyboardEventLike = {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  preventDefault: () => void;
};

export type PointerEventLike = {
  target: unknown;
};

export type FocusEventLike = {
  target: unknown;
};

export type DocumentLike = {
  activeElement?: unknown;
  body?: ElementLike | null;
  getSelection?: () => SelectionLike | null;
  createRange?: () => RangeLike;
  createElement?: (tag: string) => ElementLike;
  querySelectorAll?: (selector: string) => ArrayLike<ElementLike>;
  addEventListener: (
    type: string,
    listener: (event: any) => void,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener: (
    type: string,
    listener: (event: any) => void,
    options?: boolean | EventListenerOptions,
  ) => void;
};

export type WindowLike = {
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  performance?: { now: () => number };
};

export type AttachLongSelectionOptions = {
  /** Returns the container element holding virtualized turn elements (`[data-turn-index]`). */
  getContainer: () => ElementLike | null;
  /** Returns the scrollable history region for pointer tracking (defaults to `getContainer()`). */
  getHistoryRegion?: () => ElementLike | null;
  /** Returns the current total number of turns in the conversation model. */
  getTotalCount: () => number;
  /** Returns model plain text for turn `index` (used for unmounted middle turns on copy). */
  getPlainText: (index: number) => string;
  /** Invoked whenever the pinned turn index set changes due to selection or ⌘A. */
  onPinnedChange: (pinned: ReadonlySet<number>) => void;
  /** Optional explicit hook invoked on ⌘A/Ctrl+A with `[0]` or `[0, totalCount - 1]`. */
  onPinEndpoints?: (endpoints: readonly number[]) => void;
  /** Turn index attribute name on row elements (default: `"data-turn-index"`). */
  turnIndexAttr?: string;
  /** Optional platform hint forwarded to `shouldHandleSelectAllShortcut`. */
  platform?: "macos" | "other" | "any";
  /** Optional override for modal detection (defaults to checking `dialog[open]` and `[role="dialog"][aria-modal="true"]`). */
  hasOpenModal?: () => boolean;
  /** Optional custom reader for a DOM `Range` (defaults to off-screen layout `innerText`). */
  readRangeText?: (range: RangeLike) => string;
  /** Optional document injection for testing. */
  doc?: DocumentLike | null;
  /** Optional window injection for testing. */
  win?: WindowLike | null;
};

export type LongSelectionController = {
  /** Removes all listeners and cancels any pending ⌘A range application. */
  dispose: () => void;
  /** Cancels any in-flight ⌘A range wait (e.g. when switching conversations). */
  cancelPendingSelectAll: () => void;
};

function sameNumberList(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function asElement(node: unknown): ElementLike | null {
  if (!node || typeof node !== "object") return null;
  const candidate = node as ElementLike;
  if (typeof candidate.closest === "function") return candidate;
  if (candidate.parentElement && typeof candidate.parentElement.closest === "function") {
    return candidate.parentElement;
  }
  return null;
}

function isEditableTarget(node: unknown): boolean {
  const el = asElement(node);
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  return el.closest?.(EDITABLE_SELECTOR) != null;
}

function isInteractivePointerTarget(node: unknown): boolean {
  const el = asElement(node);
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  return el.closest?.(INTERACTIVE_POINTER_SELECTOR) != null;
}

function detectOpenModalOverlay(doc: DocumentLike, container: ElementLike | null): boolean {
  if (typeof doc.querySelectorAll !== "function") return false;

  const openDialogs = Array.from(doc.querySelectorAll(TOP_LAYER_DIALOG_SELECTOR));
  if (openDialogs.length > 0) {
    const topmost = openDialogs[openDialogs.length - 1];
    const ownDialog = container?.closest?.(TOP_LAYER_DIALOG_SELECTOR) ?? null;
    if (!ownDialog || ownDialog !== topmost) return true;

    const nestedModals =
      typeof topmost.querySelectorAll === "function"
        ? Array.from(topmost.querySelectorAll(MODAL_DIALOG_SELECTOR))
        : [];
    if (nestedModals.length === 0) return false;
    const ownModal = container?.closest?.(MODAL_DIALOG_SELECTOR) ?? null;
    return ownModal === null || ownModal !== nestedModals[nestedModals.length - 1];
  }

  const modals = Array.from(doc.querySelectorAll(MODAL_DIALOG_SELECTOR));
  if (modals.length === 0) return false;
  const ownModal = container?.closest?.(MODAL_DIALOG_SELECTOR) ?? null;
  return ownModal === null || ownModal !== modals[modals.length - 1];
}

function defaultReadRangeText(doc: DocumentLike, range: RangeLike): string {
  if (
    typeof doc.createElement === "function" &&
    doc.body &&
    typeof doc.body.append === "function" &&
    typeof range.cloneContents === "function"
  ) {
    const box = doc.createElement("div");
    if (box.style) {
      box.style.cssText =
        "position:fixed;left:-100000px;top:0;width:800px;white-space:normal;pointer-events:none";
    }
    box.append?.(range.cloneContents());
    doc.body.append(box);
    const text =
      typeof box.innerText === "string"
        ? box.innerText
        : typeof box.textContent === "string"
          ? box.textContent
          : "";
    box.remove?.();
    return text;
  }
  return typeof range.toString === "function" ? range.toString() : "";
}

function findTurnElement(
  node: unknown,
  container: ElementLike,
  attr: string,
): ElementLike | null {
  const el = asElement(node);
  if (!el || typeof el.closest !== "function") return null;
  const turnEl = el.closest(`[${attr}]`);
  if (!turnEl || !container.contains(turnEl)) return null;
  return turnEl;
}

function readTurnIndex(turnEl: ElementLike | null, attr: string): number | null {
  if (!turnEl || typeof turnEl.getAttribute !== "function") return null;
  const raw = turnEl.getAttribute(attr);
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function queryTurnElement(
  container: ElementLike,
  index: number,
  attr: string,
): ElementLike | null {
  return container.querySelector?.(`[${attr}="${index}"]`) ?? null;
}

function collectMountedTurns(
  container: ElementLike,
  lo: number,
  hi: number,
  attr: string,
): { mountedIndexes: Set<number>; mountedByIndex: Map<number, ElementLike> } {
  const mountedIndexes = new Set<number>();
  const mountedByIndex = new Map<number, ElementLike>();

  if (typeof container.querySelectorAll === "function") {
    const nodes = Array.from(container.querySelectorAll(`[${attr}]`));
    for (const el of nodes) {
      if (!container.contains(el)) continue;
      const idx = readTurnIndex(el, attr);
      if (idx === null) continue;
      mountedIndexes.add(idx);
      if (!mountedByIndex.has(idx)) {
        mountedByIndex.set(idx, el);
      }
    }
    return { mountedIndexes, mountedByIndex };
  }

  for (let i = lo; i <= hi; i++) {
    const el = queryTurnElement(container, i, attr);
    if (el !== null) {
      mountedIndexes.add(i);
      mountedByIndex.set(i, el);
    }
  }
  return { mountedIndexes, mountedByIndex };
}

/**
 * Attaches cross-virtual-row selection pinning, cross-virtual copy assembly,
 * and history-scoped `⌘A`/`Ctrl+A` select-all to a virtualized conversation list.
 *
 * Call `dispose()` on cleanup to remove every listener and cancel pending frames.
 */
export function attachLongSelection(
  options: AttachLongSelectionOptions,
): LongSelectionController {
  const doc: DocumentLike | null =
    options.doc !== undefined
      ? options.doc
      : typeof document !== "undefined"
        ? (document as unknown as DocumentLike)
        : null;

  const win: WindowLike | null =
    options.win !== undefined
      ? options.win
      : typeof window !== "undefined"
        ? (window as unknown as WindowLike)
        : null;

  if (!doc) {
    return {
      dispose() {},
      cancelPendingSelectAll() {},
    };
  }

  const turnIndexAttr = options.turnIndexAttr ?? DEFAULT_TURN_INDEX_ATTR;
  const now = () =>
    win?.performance?.now?.() ??
    (typeof performance !== "undefined" ? performance.now() : Date.now());
  const readRange = (range: RangeLike) =>
    options.readRangeText ? options.readRangeText(range) : defaultReadRangeText(doc, range);

  let disposed = false;
  let lastPinned: readonly number[] = [];
  let lastPointerInHistory = false;
  let lastPointerAt = 0;

  let selectAllToken = 0;
  let pendingSelectAllToken: number | null = null;
  let pendingRafId: number | null = null;

  const emitPinned = (next: readonly number[]) => {
    if (sameNumberList(lastPinned, next)) return;
    lastPinned = next;
    options.onPinnedChange(new Set(next));
  };

  const syncPinnedFromCurrentSelection = () => {
    if (disposed) return;
    const container = options.getContainer();
    const selection = doc.getSelection?.() ?? null;
    if (!container || container.isConnected === false || !selection || selection.isCollapsed) {
      emitPinned([]);
      return;
    }

    const anchorIdx = getIndexOfNode(selection.anchorNode, container);
    const focusIdx = getIndexOfNode(selection.focusNode, container);
    const result = computePinnedRangeFromSelection(
      anchorIdx,
      focusIdx,
      options.getTotalCount(),
    );
    emitPinned(result ? result.pinned : []);
  };

  const cancelPendingSelectAll = (syncSelection = true) => {
    const hadPending = pendingSelectAllToken !== null;
    selectAllToken += 1;
    pendingSelectAllToken = null;
    if (pendingRafId !== null && typeof win?.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(pendingRafId);
    }
    pendingRafId = null;
    if (hadPending && syncSelection && !disposed) {
      syncPinnedFromCurrentSelection();
    }
  };

  const getIndexOfNode = (node: unknown, container: ElementLike): number | null => {
    if (!node || !container.contains(node)) return null;
    const turnEl = findTurnElement(node, container, turnIndexAttr);
    return readTurnIndex(turnEl, turnIndexAttr);
  };

  const onSelectionChange = () => {
    if (disposed) return;
    // While waiting for ⌘A endpoint rows to mount, keep pinned endpoints intact.
    if (pendingSelectAllToken !== null) return;
    syncPinnedFromCurrentSelection();
  };

  const onCopy = (event: ClipboardEventLike) => {
    if (disposed) return;
    const container = options.getContainer();
    const selection = doc.getSelection?.() ?? null;
    if (
      !container ||
      !selection ||
      selection.isCollapsed ||
      !selection.rangeCount ||
      !event.clipboardData
    ) {
      return;
    }

    const range = selection.getRangeAt(0);
    if (!range) return;
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
      return;
    }

    const startIdx = getIndexOfNode(range.startContainer, container);
    const endIdx = getIndexOfNode(range.endContainer, container);
    if (startIdx === null || endIdx === null) return;

    const lo = Math.min(startIdx, endIdx);
    const hi = Math.max(startIdx, endIdx);
    if (lo === hi) return;

    const { mountedIndexes, mountedByIndex } = collectMountedTurns(
      container,
      lo,
      hi,
      turnIndexAttr,
    );
    if (areAllIndexesMounted(lo, hi, mountedIndexes)) {
      // All rows in range are mounted: let browser copy rich HTML natively.
      return;
    }

    // Read each edge strictly within its own Range endpoint container element so
    // even non-monotonic DOM mount order (startIdx > endIdx) never throws.
    const startRangeEl = mountedByIndex.get(startIdx) ?? null;
    const endRangeEl = mountedByIndex.get(endIdx) ?? null;

    let startEdgeText: string;
    if (startRangeEl && typeof doc.createRange === "function") {
      const part = doc.createRange();
      part.setStart(range.startContainer, range.startOffset);
      part.setEnd(startRangeEl, startRangeEl.childNodes?.length ?? 0);
      startEdgeText = readRange(part);
    } else {
      startEdgeText = options.getPlainText(startIdx);
    }

    let endEdgeText: string;
    if (endRangeEl && typeof doc.createRange === "function") {
      const part = doc.createRange();
      part.setStart(endRangeEl, 0);
      part.setEnd(range.endContainer, range.endOffset);
      endEdgeText = readRange(part);
    } else {
      endEdgeText = options.getPlainText(endIdx);
    }

    const assembled = assembleCrossVirtualCopyText({
      start: startIdx,
      end: endIdx,
      startEdgeText,
      endEdgeText,
      getMiddlePlainText: options.getPlainText,
      mountedIndexes,
    });
    if (assembled === null) return;

    event.clipboardData.setData("text/plain", assembled);
    event.preventDefault();
  };

  const onPointerDown = (event: PointerEventLike) => {
    if (disposed) return;
    cancelPendingSelectAll(true);

    const historyRegion = options.getHistoryRegion?.() ?? options.getContainer();
    lastPointerInHistory =
      historyRegion != null &&
      event.target != null &&
      historyRegion.contains(event.target) &&
      !isInteractivePointerTarget(event.target);
    lastPointerAt = now();
  };

  const onFocusIn = (event: FocusEventLike) => {
    if (disposed) return;
    if (now() - lastPointerAt > 300) {
      lastPointerInHistory = false;
    } else if (isEditableTarget(event.target)) {
      lastPointerInHistory = false;
    }
  };

  const tryApplySelectAllRange = (token: number, expectedCount: number): boolean => {
    if (disposed || token !== selectAllToken) return true;

    const currentCount = options.getTotalCount();
    if (currentCount !== expectedCount || currentCount <= 0) {
      pendingSelectAllToken = null;
      syncPinnedFromCurrentSelection();
      return true;
    }

    const container = options.getContainer();
    if (!container || container.isConnected === false) {
      pendingSelectAllToken = null;
      emitPinned([]);
      return true;
    }

    const firstEl = queryTurnElement(container, 0, turnIndexAttr);
    const lastEl = queryTurnElement(container, expectedCount - 1, turnIndexAttr);
    if (!firstEl || !lastEl) return false;

    pendingSelectAllToken = null;

    if (typeof doc.createRange !== "function") return true;
    const range = doc.createRange();
    range.setStart(firstEl, 0);
    range.setEnd(lastEl, lastEl.childNodes?.length ?? 0);

    const active = asElement(doc.activeElement);
    if (active && !container.contains(active) && typeof active.blur === "function") {
      active.blur();
    }

    const selection = doc.getSelection?.() ?? null;
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    return true;
  };

  const scheduleSelectAllMountWait = (
    token: number,
    expectedCount: number,
    remainingFrames: number,
  ) => {
    const step = () => {
      pendingRafId = null;
      if (disposed || token !== selectAllToken) return;
      const finished = tryApplySelectAllRange(token, expectedCount);
      if (finished) return;
      if (remainingFrames > 0) {
        scheduleSelectAllMountWait(token, expectedCount, remainingFrames - 1);
      } else {
        // Endpoints did not mount in time; release pending lock and reconcile
        // pinned endpoints with the actual selection so no orphan pins remain.
        if (pendingSelectAllToken === token) {
          pendingSelectAllToken = null;
          syncPinnedFromCurrentSelection();
        }
      }
    };

    if (typeof win?.requestAnimationFrame === "function") {
      pendingRafId = win.requestAnimationFrame(step);
    } else {
      queueMicrotask(step);
    }
  };

  const onKeyDown = (event: KeyboardEventLike) => {
    if (disposed) return;

    const container = options.getContainer();
    const totalCount = options.getTotalCount();
    const hasOpenModal = options.hasOpenModal
      ? options.hasOpenModal()
      : detectOpenModalOverlay(doc, container);

    const shouldIntercept = shouldHandleSelectAllShortcut({
      key: event.key,
      metaKey: Boolean(event.metaKey),
      ctrlKey: Boolean(event.ctrlKey),
      altKey: Boolean(event.altKey),
      shiftKey: Boolean(event.shiftKey),
      defaultPrevented: Boolean(event.defaultPrevented),
      isComposing: Boolean(event.isComposing || event.keyCode === 229),
      lastPointerInHistory,
      focusInEditable: isEditableTarget(doc.activeElement),
      hasOpenModal,
      totalCount,
      platform: options.platform,
    });

    if (!shouldIntercept || !container || container.isConnected === false) return;

    event.preventDefault();
    cancelPendingSelectAll(false);

    const token = selectAllToken;
    const count = Math.floor(totalCount);
    const lastIndex = count - 1;
    const endpoints = lastIndex === 0 ? [0] : [0, lastIndex];

    pendingSelectAllToken = token;
    emitPinned(endpoints);
    options.onPinEndpoints?.(endpoints);

    // Wait up to two animation frames (double-rAF) or microtask ticks for the
    // virtual list to mount both endpoints before creating the Selection Range.
    queueMicrotask(() => {
      if (disposed || token !== selectAllToken) return;
      if (tryApplySelectAllRange(token, count)) return;
      scheduleSelectAllMountWait(token, count, 1);
    });
  };

  doc.addEventListener("selectionchange", onSelectionChange);
  doc.addEventListener("copy", onCopy);
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("focusin", onFocusIn);

  return {
    cancelPendingSelectAll: () => cancelPendingSelectAll(true),
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelPendingSelectAll(false);
      doc.removeEventListener("selectionchange", onSelectionChange);
      doc.removeEventListener("copy", onCopy);
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("focusin", onFocusIn);
    },
  };
}
