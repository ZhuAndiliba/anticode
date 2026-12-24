/**
 * Framework-agnostic virtualized conversation feed layout engine.
 *
 * Pure TypeScript with zero DOM or external dependencies:
 * - Role/content/code/segment-aware height estimation (`estimateMessageHeight`)
 * - Stable key-indexed measurement cache & prefix-sum offset table (`createVirtualFeedState`)
 * - O(log N) binary-search visible range + overscan + pinned index union (`computeVirtualRange`)
 * - Strict above-viewport scroll compensation (`computeAboveViewportScrollDelta`)
 * - Precise index alignment for find/minimap jumps (`computeScrollToIndexTop`)
 * - Model-driven minimap projection without full DOM residency (`buildMinimapModelEntries`)
 */

export type VirtualFeedRole = "you" | "user" | "assistant" | "error";

export type VirtualFeedSegmentLike = {
  kind: string;
  text?: string | null;
  summary?: string | null;
  items?: readonly unknown[] | null;
  label?: string | null;
  detail?: string | null;
  title?: string | null;
  output?: string | null;
  running?: boolean;
  status?: string | null;
};

export type VirtualFeedMessageLike = {
  role: VirtualFeedRole | string;
  text?: string | null;
  images?: readonly unknown[] | null;
  cancelled?: boolean;
  activities?: readonly unknown[] | null;
  toolCount?: number;
  segments?: readonly VirtualFeedSegmentLike[] | null;
  stepIndex?: number;
};

export type VirtualItemOffset = {
  index: number;
  key: string;
  start: number;
  size: number;
  end: number;
  measured: boolean;
};

export type VirtualRow = VirtualItemOffset & {
  pinned: boolean;
};

export type VirtualFeedLayout = {
  offsets: VirtualItemOffset[];
  totalHeight: number;
  paddingStart: number;
  paddingEnd: number;
  gap: number;
};

export type VirtualFeedOptions = {
  paddingStart?: number;
  paddingEnd?: number;
  gap?: number;
  defaultEstimate?: number;
  maxCacheEntries?: number;
};

export type MeasuredSizeUpdate = {
  changed: boolean;
  index: number;
  key: string;
  itemStart: number;
  oldSize: number;
  newSize: number;
  delta: number;
  totalHeight: number;
};

export type MeasuredSizeBatchEntry = {
  key?: string;
  index?: number;
  size: number;
};

export type MeasuredSizeBatchResult = {
  changedCount: number;
  scrollDelta: number;
  updates: MeasuredSizeUpdate[];
  totalHeight: number;
};

export type VirtualFeedState = {
  syncItems: <T>(
    items: readonly T[],
    getKey: (item: T, index: number) => string,
    estimate: (item: T, index: number) => number,
  ) => VirtualFeedLayout;
  updateMeasuredSize: (
    keyOrIndex: string | number,
    measuredSize: number,
    minDelta?: number,
  ) => MeasuredSizeUpdate | null;
  updateMeasuredSizesBatch: (
    entries: readonly MeasuredSizeBatchEntry[],
    options?: {
      minDelta?: number;
      prevScrollTop?: number;
      epsilon?: number;
      isAnchored?: boolean;
    },
  ) => MeasuredSizeBatchResult;
  invalidateMeasured: (keys?: readonly string[]) => void;
  clearMeasured: () => void;
  reset: () => void;
  getLayout: () => VirtualFeedLayout;
  getOffset: (index: number) => VirtualItemOffset | undefined;
  getOffsetByKey: (key: string) => VirtualItemOffset | undefined;
  getIndexByKey: (key: string) => number;
  getMeasuredSize: (key: string) => number | undefined;
  getMeasuredCount: () => number;
};

export type ComputeVirtualRangeParams = {
  offsets: readonly VirtualItemOffset[];
  totalHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscanPx?: number;
  overscanCount?: number;
  pinnedIndexes?: Iterable<number> | null;
  shortListThreshold?: number;
};

export type VirtualRangeResult = {
  rows: VirtualRow[];
  startIndex: number;
  endIndex: number;
  visibleStartIndex: number;
  visibleEndIndex: number;
  totalHeight: number;
  isShortList: boolean;
};

export type AboveViewportScrollDeltaParams = {
  prevScrollTop: number;
  itemStart: number;
  oldSize: number;
  newSize: number;
  epsilon?: number;
  isAnchored?: boolean;
};

export type ScrollToIndexAlign = "start" | "center" | "end" | "nearest";

export type ComputeScrollToIndexParams = {
  offsets: readonly VirtualItemOffset[];
  totalHeight: number;
  viewportHeight: number;
  index: number;
  align?: ScrollToIndexAlign;
  currentScrollTop?: number;
  marginPx?: number;
};

export type MinimapModelInputItem = VirtualFeedMessageLike & {
  index?: number;
  key?: string;
};

export type MinimapModelEntry = {
  index: number;
  key: string;
  role: "you" | "assistant" | "error";
  topRatio: number;
  heightRatio: number;
  centerRatio: number;
  start: number;
  size: number;
  end: number;
  hasCode: boolean;
  snippet: string;
  textLength: number;
  toolCount: number;
  barWidthPx: number;
};

export type BuildMinimapModelOptions = {
  filterEmpty?: boolean;
  maxSnippetLength?: number;
  emptySnippetFallback?: string;
};

export type FindActiveMinimapIndexParams = {
  offsets: readonly VirtualItemOffset[];
  totalHeight: number;
  scrollTop: number;
  viewportHeight: number;
  focalRatio?: number;
  topSnapPx?: number;
  bottomSnapPx?: number;
};

const DEFAULT_CONTAINER_WIDTH = 760;
const MIN_CONTAINER_WIDTH = 240;
const MAX_CONTAINER_WIDTH = 1400;
const DEFAULT_ESTIMATE_HEIGHT = 84;
const DEFAULT_OVERSCAN_PX = 320;
const DEFAULT_OVERSCAN_COUNT = 2;
const DEFAULT_MAX_CACHE_ENTRIES = 10_000;
const FENCED_CODE_START_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCED_CODE_ANY_RE = /(?:^|\n) {0,3}(?:`{3,}|~{3,})/;
const NEXT_BUTTON_TAG_RE = /\[next-button:[^\]]*\]/g;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\([^)\n]+\)/g;

function normalizeRole(role: string): "you" | "assistant" | "error" {
  if (role === "you" || role === "user") return "you";
  if (role === "error") return "error";
  return "assistant";
}

function visualCharUnits(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Wide CJK / fullwidth / emoji symbols take ~1.85x width of Latin characters
    units += code > 0x2e7f ? 1.85 : 1;
  }
  return units;
}

function estimateMarkdownBlockHeight(
  text: string,
  contentWidthPx: number,
  lineHeightPx: number,
): { height: number; codeBlocks: number } {
  const trimmed = text.trim();
  if (!trimmed) return { height: 0, codeBlocks: 0 };

  const charsPerLine = Math.max(18, Math.floor(contentWidthPx / 8.5));
  const lines = trimmed.split(/\r?\n/);

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let codeBlocks = 0;
  let currentCodeLines = 0;
  let totalHeight = 0;
  let blankStreak = 0;

  const flushCodeBlock = () => {
    // Collapsed long code preview caps initial rendered height around ~16 lines
    const visibleLines = Math.min(16, Math.max(1, currentCodeLines));
    totalHeight += 46 + visibleLines * 20;
    currentCodeLines = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      const closeMatch = line.match(FENCED_CODE_START_RE);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen &&
        line.slice(closeMatch[0].length).trim().length === 0
      ) {
        inFence = false;
        flushCodeBlock();
      } else {
        currentCodeLines += 1;
      }
      continue;
    }

    const openMatch = line.match(FENCED_CODE_START_RE);
    if (openMatch) {
      inFence = true;
      fenceChar = openMatch[1][0];
      fenceLen = openMatch[1].length;
      codeBlocks += 1;
      currentCodeLines = 0;
      blankStreak = 0;
      continue;
    }

    if (line.trim().length === 0) {
      blankStreak += 1;
      if (blankStreak === 1) totalHeight += 10;
      continue;
    }

    blankStreak = 0;
    const displayLine = line
      .replace(NEXT_BUTTON_TAG_RE, "")
      .replace(MARKDOWN_LINK_RE, "$1");
    if (displayLine.trim().length === 0) {
      continue;
    }
    const units = visualCharUnits(displayLine);
    const wrappedLines = Math.max(1, Math.ceil(units / charsPerLine));
    const isHeading = /^ {0,3}#{1,6}\s/.test(displayLine);
    totalHeight += wrappedLines * (isHeading ? lineHeightPx + 6 : lineHeightPx);
  }

  if (inFence) {
    flushCodeBlock();
  }

  return { height: totalHeight, codeBlocks };
}

function countMessageTools(msg: VirtualFeedMessageLike): number {
  let count = typeof msg.toolCount === "number" && msg.toolCount > 0 ? msg.toolCount : 0;
  if (msg.segments && msg.segments.length > 0) {
    let segTools = 0;
    for (let i = 0; i < msg.segments.length; i++) {
      const seg = msg.segments[i];
      if (seg.kind === "tools") {
        segTools += Math.max(1, seg.items?.length ?? 0);
      } else if (seg.kind === "task" || seg.kind === "event") {
        segTools += 1;
      }
    }
    count = Math.max(count, segTools);
  }
  if (msg.activities && msg.activities.length > 0) {
    count = Math.max(count, msg.activities.length);
  }
  return count;
}

export function hasMessageCodeBlock(msg: VirtualFeedMessageLike): boolean {
  if (normalizeRole(msg.role) !== "assistant") return false;
  if (msg.text && FENCED_CODE_ANY_RE.test(msg.text)) return true;
  if (msg.segments) {
    for (let i = 0; i < msg.segments.length; i++) {
      const seg = msg.segments[i];
      if (seg.kind === "text" && seg.text && FENCED_CODE_ANY_RE.test(seg.text)) {
        return true;
      }
    }
  }
  return false;
}

export function formatMinimapSnippet(
  raw: string,
  maxLength = 80,
  emptyFallback = "",
): string {
  const cleaned = raw
    .replace(/```[a-zA-Z0-9_+#.-]*\s*/g, " ")
    .replace(/```/g, " ")
    .replace(/~~~[a-zA-Z0-9_+#.-]*\s*/g, " ")
    .replace(/~~~/g, " ")
    .replace(/[#>\r\n]+/g, " ")
    .replace(/[*`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return emptyFallback;
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength).trimEnd()}…`;
}

function collectMessagePrimaryText(msg: VirtualFeedMessageLike): string {
  if (msg.text && msg.text.trim()) return msg.text;
  if (msg.segments && msg.segments.length > 0) {
    const parts: string[] = [];
    for (let i = 0; i < msg.segments.length; i++) {
      const seg = msg.segments[i];
      if (seg.kind === "text" && seg.text && seg.text.trim()) {
        parts.push(seg.text);
      } else if (seg.kind === "tools" && seg.summary && seg.summary.trim()) {
        parts.push(seg.summary);
      } else if (seg.kind === "event" && seg.label && seg.label.trim()) {
        parts.push(seg.label);
      } else if (seg.kind === "task" && seg.title && seg.title.trim()) {
        parts.push(seg.title);
      }
    }
    if (parts.length > 0) return parts.join(" ");
  }
  return "";
}

/**
 * Estimate initial rendered height (in px) for a chat message before DOM measurement.
 * Shared by both the virtual list engine and model-driven ChatMinimap.
 */
export function estimateMessageHeight(
  msg: VirtualFeedMessageLike,
  containerWidth = DEFAULT_CONTAINER_WIDTH,
): number {
  const safeWidth =
    Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.min(MAX_CONTAINER_WIDTH, Math.max(MIN_CONTAINER_WIDTH, containerWidth))
      : DEFAULT_CONTAINER_WIDTH;
  const role = normalizeRole(msg.role);
  const rawText = typeof msg.text === "string" ? msg.text : "";

  if (role === "error") {
    const body = estimateMarkdownBlockHeight(rawText, Math.max(180, safeWidth - 48), 22);
    return Math.max(44, Math.round(28 + body.height));
  }

  if (role === "you") {
    // User bubble sits right-aligned and narrower than the full reading column
    const bubbleWidth = Math.max(180, Math.min(safeWidth * 0.78, 620) - 32);
    const body = estimateMarkdownBlockHeight(rawText, bubbleWidth, 24);
    const imageCount = msg.images?.length ?? 0;
    const imageHeight = imageCount > 0 ? Math.min(240, Math.ceil(imageCount / 2) * 96) : 0;
    return Math.max(48, Math.round(36 + body.height + imageHeight));
  }

  // Assistant turn: header + body/timeline + optional turn footer
  const contentWidth = Math.max(200, safeWidth - 64);
  let bodyHeight = 0;

  if (msg.segments && msg.segments.length > 0) {
    let segTextHeight = 0;
    let lastNonEmptyTextHeight = 0;
    let collapsedStepBatches = 0;
    let inStepBatch = false;
    let runningSteps = 0;
    let totalSteps = 0;

    for (let i = 0; i < msg.segments.length; i++) {
      const seg = msg.segments[i];
      if (seg.kind === "text") {
        inStepBatch = false;
        if (seg.text && seg.text.trim().length > 0) {
          const h = estimateMarkdownBlockHeight(seg.text, contentWidth, 25).height + 8;
          segTextHeight += h;
          lastNonEmptyTextHeight = h;
        }
      } else {
        if (!inStepBatch) {
          collapsedStepBatches += 1;
          inStepBatch = true;
        }
        const stepWeight = seg.kind === "tools" ? Math.max(1, seg.items?.length ?? 1) : 1;
        totalSteps += stepWeight;
        if (seg.running || seg.status === "running") {
          runningSteps += 1;
        }
      }
    }

    if (runningSteps === 0 && totalSteps > 0) {
      // Completed turns fold intermediate steps/commentary into a single summary row by default,
      // leaving only the final answer text visible.
      const finalTextHeight =
        lastNonEmptyTextHeight > 0
          ? lastNonEmptyTextHeight
          : rawText
            ? estimateMarkdownBlockHeight(rawText, contentWidth, 25).height
            : 0;
      bodyHeight = finalTextHeight + 36;
    } else {
      const stepsHeight =
        collapsedStepBatches * 32 +
        Math.min(180, Math.floor(totalSteps / 3) * 14) +
        runningSteps * 48;
      const fallbackTextHeight = rawText
        ? estimateMarkdownBlockHeight(rawText, contentWidth, 25).height
        : 0;
      bodyHeight = Math.max(segTextHeight, fallbackTextHeight) + stepsHeight;
    }
  } else {
    const textEst = estimateMarkdownBlockHeight(rawText, contentWidth, 25);
    bodyHeight = textEst.height;
    const toolCount = countMessageTools(msg);
    if (toolCount > 0) {
      bodyHeight += 34 + Math.min(120, Math.floor(toolCount / 3) * 14);
    }
  }

  const imageCount = msg.images?.length ?? 0;
  if (imageCount > 0) {
    bodyHeight += Math.min(280, Math.ceil(imageCount / 2) * 110);
  }

  // Assistant header + padding + turn footer allowance when text is present
  const chromeHeight = rawText.trim().length > 0 ? 72 : 52;
  return Math.max(56, Math.round(chromeHeight + bodyHeight));
}

/**
 * Binary search: first index whose `end > targetY`.
 * Returns `offsets.length - 1` when all items end at or before `targetY`.
 */
function findFirstEndingAfter(offsets: readonly VirtualItemOffset[], targetY: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid].end <= targetY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Binary search: last index whose `start < targetY`.
 * Returns `0` when all items start at or after `targetY`.
 */
function findLastStartingBefore(offsets: readonly VirtualItemOffset[], targetY: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid].start < targetY) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/**
 * Compute visible + overscan rows merged with any pinned indexes (e.g. long-selection endpoints,
 * active find hit, currently editing bubble, streaming tail) in strictly ascending order with
 * zero duplicate indexes.
 */
export function computeVirtualRange(params: ComputeVirtualRangeParams): VirtualRangeResult {
  const {
    offsets,
    totalHeight,
    scrollTop,
    viewportHeight,
    overscanPx,
    overscanCount,
    pinnedIndexes,
    shortListThreshold = 0,
  } = params;

  const count = offsets.length;
  const safeTotalHeight = Math.max(0, Number.isFinite(totalHeight) ? totalHeight : 0);
  if (count === 0) {
    return {
      rows: [],
      startIndex: -1,
      endIndex: -1,
      visibleStartIndex: -1,
      visibleEndIndex: -1,
      totalHeight: safeTotalHeight,
      isShortList: true,
    };
  }

  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const safeViewport = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0);
  const viewportBottom = safeScrollTop + Math.max(1, safeViewport);

  const visibleStartIndex = findFirstEndingAfter(offsets, safeScrollTop);
  const visibleEndIndex = Math.max(
    visibleStartIndex,
    findLastStartingBefore(offsets, viewportBottom),
  );

  const pinnedSet = new Set<number>();
  if (pinnedIndexes) {
    for (const rawIndex of pinnedIndexes) {
      if (Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < count) {
        pinnedSet.add(rawIndex);
      }
    }
  }

  const isShortList = shortListThreshold > 0 && count <= shortListThreshold;
  let startIndex: number;
  let endIndex: number;

  if (isShortList) {
    startIndex = 0;
    endIndex = count - 1;
  } else {
    const effOverscanPx =
      overscanPx !== undefined
        ? Math.max(0, Number.isFinite(overscanPx) ? overscanPx : 0)
        : overscanCount !== undefined
          ? 0
          : DEFAULT_OVERSCAN_PX;
    const effOverscanCount =
      overscanCount !== undefined
        ? Math.max(0, Number.isFinite(overscanCount) ? Math.floor(overscanCount) : 0)
        : overscanPx !== undefined
          ? 0
          : DEFAULT_OVERSCAN_COUNT;

    const pxStart =
      effOverscanPx > 0
        ? findFirstEndingAfter(offsets, Math.max(0, safeScrollTop - effOverscanPx))
        : visibleStartIndex;
    const pxEnd =
      effOverscanPx > 0
        ? Math.max(pxStart, findLastStartingBefore(offsets, viewportBottom + effOverscanPx))
        : visibleEndIndex;

    const cntStart = Math.max(0, visibleStartIndex - effOverscanCount);
    const cntEnd = Math.min(count - 1, visibleEndIndex + effOverscanCount);

    startIndex = Math.min(pxStart, cntStart);
    endIndex = Math.max(pxEnd, cntEnd);
  }

  const beforePinned: number[] = [];
  const afterPinned: number[] = [];
  if (pinnedSet.size > 0) {
    for (const idx of pinnedSet) {
      if (idx < startIndex) beforePinned.push(idx);
      else if (idx > endIndex) afterPinned.push(idx);
    }
    if (beforePinned.length > 1) beforePinned.sort((a, b) => a - b);
    if (afterPinned.length > 1) afterPinned.sort((a, b) => a - b);
  }

  const rows: VirtualRow[] = [];
  for (let i = 0; i < beforePinned.length; i++) {
    const item = offsets[beforePinned[i]];
    rows.push({ ...item, pinned: true });
  }
  for (let i = startIndex; i <= endIndex; i++) {
    const item = offsets[i];
    rows.push({ ...item, pinned: pinnedSet.has(i) });
  }
  for (let i = 0; i < afterPinned.length; i++) {
    const item = offsets[afterPinned[i]];
    rows.push({ ...item, pinned: true });
  }

  return {
    rows,
    startIndex,
    endIndex,
    visibleStartIndex,
    visibleEndIndex,
    totalHeight: safeTotalHeight,
    isShortList,
  };
}

/**
 * Compute scrollTop compensation when an item's measured size changes.
 *
 * CRITICAL INVARIANT:
 * - Only returns `newSize - oldSize` when the resized item lies COMPLETELY above
 *   the current viewport top (`itemStart + oldSize <= prevScrollTop + epsilon`).
 * - Any resize inside or below the viewport (such as streaming token growth) ALWAYS
 *   returns `0` so the user's viewport is never forcefully yanked.
 */
export function computeAboveViewportScrollDelta(params: AboveViewportScrollDeltaParams): number {
  const { prevScrollTop, itemStart, oldSize, newSize, epsilon = 1, isAnchored = false } = params;
  if (isAnchored) return 0;
  if (
    !Number.isFinite(prevScrollTop) ||
    !Number.isFinite(itemStart) ||
    !Number.isFinite(oldSize) ||
    !Number.isFinite(newSize)
  ) {
    return 0;
  }

  const delta = newSize - oldSize;
  if (delta === 0) return 0;

  if (prevScrollTop <= 0 && itemStart >= 0) return 0;

  const safeEpsilon = Number.isFinite(epsilon) ? Math.max(0, epsilon) : 1;
  if (oldSize <= 0) {
    return itemStart < prevScrollTop ? delta : 0;
  }

  const itemEnd = itemStart + oldSize;
  return itemEnd <= prevScrollTop + safeEpsilon ? delta : 0;
}

/**
 * Compute target `scrollTop` to bring `index` into view with the requested alignment.
 * Used by ChatFindBar (jumping to unmounted turns) and ChatMinimap clicks.
 */
export function computeScrollToIndexTop(params: ComputeScrollToIndexParams): number {
  const {
    offsets,
    totalHeight,
    viewportHeight,
    index,
    align = "start",
    currentScrollTop = 0,
    marginPx = 0,
  } = params;

  const count = offsets.length;
  if (count === 0) return 0;

  const safeViewport = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0);
  const safeTotal = Math.max(0, Number.isFinite(totalHeight) ? totalHeight : 0);
  const maxScroll = Math.max(0, safeTotal - safeViewport);
  const clampedIndex = Math.max(0, Math.min(count - 1, Math.trunc(index)));
  const item = offsets[clampedIndex];
  const margin = Math.max(0, Number.isFinite(marginPx) ? marginPx : 0);

  let target: number;
  if (align === "start") {
    target = item.start - margin;
  } else if (align === "center") {
    target = item.start + item.size / 2 - safeViewport / 2;
  } else if (align === "end") {
    target = item.end - safeViewport + margin;
  } else {
    // align === "nearest"
    const cur = Math.max(0, Math.min(maxScroll, Number.isFinite(currentScrollTop) ? currentScrollTop : 0));
    const viewTop = cur + margin;
    const viewBottom = cur + safeViewport - margin;
    if (item.start >= viewTop && item.end <= viewBottom) {
      return cur;
    }
    if (item.start <= cur && item.end >= cur + safeViewport) {
      return cur;
    }
    if (item.start < viewTop) {
      target = item.start - margin;
    } else {
      target = item.end - safeViewport + margin;
    }
  }

  if (!Number.isFinite(target)) return 0;
  return Math.max(0, Math.min(maxScroll, target));
}

function minimapBarWidthPx(role: "you" | "assistant" | "error", textLength: number): number {
  if (role === "you") return 14;
  if (role === "error") return 15;
  if (textLength < 80) return 10;
  if (textLength < 280) return 14;
  if (textLength < 700) return 18;
  return 22;
}

/**
 * Project full message data model + virtual offset table into minimap entries
 * with proportional top/height/center ratios and metadata — zero DOM dependency.
 */
export function buildMinimapModelEntries(
  items: readonly MinimapModelInputItem[],
  offsets: readonly VirtualItemOffset[],
  totalHeight: number,
  options?: BuildMinimapModelOptions,
): MinimapModelEntry[] {
  if (items.length === 0) return [];

  const filterEmpty = options?.filterEmpty ?? false;
  const maxSnippetLength = options?.maxSnippetLength ?? 80;
  const emptySnippetFallback = options?.emptySnippetFallback ?? "";
  const effectiveTotal =
    Number.isFinite(totalHeight) && totalHeight > 0
      ? totalHeight
      : offsets.length > 0
        ? Math.max(1, offsets[offsets.length - 1].end)
        : 1;

  const entries: MinimapModelEntry[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const msgIndex =
      typeof item.index === "number" && Number.isInteger(item.index) && item.index >= 0
        ? item.index
        : i;
    const rawText = typeof item.text === "string" ? item.text : "";
    const hasContent =
      rawText.trim().length > 0 ||
      Boolean(item.cancelled) ||
      (item.segments?.length ?? 0) > 0 ||
      (item.activities?.length ?? 0) > 0 ||
      (item.images?.length ?? 0) > 0;
    if (filterEmpty && !hasContent) continue;

    const offset = offsets[msgIndex];
    const start = offset ? offset.start : 0;
    const size = offset ? offset.size : estimateMessageHeight(item);
    const end = offset ? offset.end : start + size;
    const key = offset?.key ?? item.key ?? String(msgIndex);

    const role = normalizeRole(item.role);
    const primaryText = collectMessagePrimaryText(item);
    const textLength = primaryText.trim().length;
    const topRatio = Math.max(0, Math.min(1, start / effectiveTotal));
    const heightRatio = Math.max(0, Math.min(1, size / effectiveTotal));
    const centerRatio = Math.max(0, Math.min(1, (start + size / 2) / effectiveTotal));

    entries.push({
      index: msgIndex,
      key,
      role,
      topRatio,
      heightRatio,
      centerRatio,
      start,
      size,
      end,
      hasCode: hasMessageCodeBlock(item),
      snippet: formatMinimapSnippet(primaryText, maxSnippetLength, emptySnippetFallback),
      textLength,
      toolCount: countMessageTools(item),
      barWidthPx: minimapBarWidthPx(role, textLength),
    });
  }

  return entries;
}

/**
 * Determine active message index for ChatMinimap purely from virtual offsets & scroll metrics,
 * eliminating the need to query DOM `[data-msg-index]` nodes across unmounted turns.
 */
export function findActiveMinimapIndex(params: FindActiveMinimapIndexParams): number {
  const {
    offsets,
    totalHeight,
    scrollTop,
    viewportHeight,
    focalRatio = 0.35,
    topSnapPx = 12,
    bottomSnapPx = 16,
  } = params;

  const count = offsets.length;
  if (count === 0) return -1;

  const safeViewport = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0);
  const safeTotal = Math.max(0, Number.isFinite(totalHeight) ? totalHeight : 0);
  const maxScroll = Math.max(0, safeTotal - safeViewport);
  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);

  if (maxScroll <= 4) return offsets[count - 1].index;
  if (safeScrollTop <= topSnapPx) return offsets[0].index;
  if (maxScroll - safeScrollTop <= bottomSnapPx) return offsets[count - 1].index;

  const clampedRatio = Math.max(0, Math.min(1, Number.isFinite(focalRatio) ? focalRatio : 0.35));
  const focalY = safeScrollTop + safeViewport * clampedRatio;
  const candidate = findFirstEndingAfter(offsets, focalY);
  if (candidate === 0) return offsets[0].index;

  const cur = offsets[candidate];
  const prev = offsets[candidate - 1];
  const distToCur = Math.max(0, cur.start - focalY);
  const distToPrev = Math.max(0, focalY - prev.end);
  return distToCur >= distToPrev ? prev.index : cur.index;
}

/**
 * Stateful virtual feed layout manager with stable-key measurement caching
 * and incremental prefix-sum synchronization.
 */
export function createVirtualFeedState(options?: VirtualFeedOptions): VirtualFeedState {
  const paddingStart = Math.max(0, options?.paddingStart ?? 0);
  const paddingEnd = Math.max(0, options?.paddingEnd ?? 0);
  const gap = Math.max(0, options?.gap ?? 0);
  const defaultEstimate = Math.max(1, options?.defaultEstimate ?? DEFAULT_ESTIMATE_HEIGHT);
  const maxCacheEntries = Math.max(256, options?.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES);

  const measuredSizes = new Map<string, number>();
  let offsets: VirtualItemOffset[] = [];
  let indexByKey = new Map<string, number>();
  let totalHeight = paddingStart + paddingEnd;

  function recomputeFrom(startIndex: number, sourceOffsets: VirtualItemOffset[] = offsets): void {
    const count = sourceOffsets.length;
    if (count === 0) {
      offsets = [];
      totalHeight = paddingStart + paddingEnd;
      return;
    }

    const from = Math.max(0, Math.min(count - 1, startIndex));
    const nextOffsets = sourceOffsets === offsets ? offsets.slice() : sourceOffsets;
    let cursor = from === 0 ? paddingStart : nextOffsets[from - 1].end + gap;
    for (let i = from; i < count; i++) {
      const item = nextOffsets[i];
      const start = cursor;
      const end = start + item.size;
      if (item.start !== start || item.end !== end) {
        nextOffsets[i] = { ...item, start, end };
      }
      cursor = end + (i + 1 < count ? gap : 0);
    }
    offsets = nextOffsets;
    totalHeight = nextOffsets[count - 1].end + paddingEnd;
  }

  function pruneMeasuredIfNeeded(): void {
    if (measuredSizes.size <= maxCacheEntries) return;
    for (const key of measuredSizes.keys()) {
      if (!indexByKey.has(key)) {
        measuredSizes.delete(key);
        if (measuredSizes.size <= maxCacheEntries) break;
      }
    }
  }

  function resolveIndex(keyOrIndex: string | number): number {
    if (typeof keyOrIndex === "number") {
      return Number.isInteger(keyOrIndex) && keyOrIndex >= 0 && keyOrIndex < offsets.length
        ? keyOrIndex
        : -1;
    }
    return indexByKey.get(keyOrIndex) ?? -1;
  }

  function getLayout(): VirtualFeedLayout {
    return {
      offsets,
      totalHeight,
      paddingStart,
      paddingEnd,
      gap,
    };
  }

  function syncItems<T>(
    items: readonly T[],
    getKey: (item: T, index: number) => string,
    estimate: (item: T, index: number) => number,
  ): VirtualFeedLayout {
    const count = items.length;
    const nextOffsets: VirtualItemOffset[] = new Array(count);
    const nextIndexByKey = new Map<string, number>();
    let cursor = paddingStart;

    for (let i = 0; i < count; i++) {
      const key = getKey(items[i], i);
      const cached = measuredSizes.get(key);
      let size: number;
      let measured: boolean;
      if (cached !== undefined) {
        size = cached;
        measured = true;
      } else {
        const est = estimate(items[i], i);
        size = Number.isFinite(est) && est >= 0 ? est : defaultEstimate;
        measured = false;
      }
      const start = cursor;
      const end = start + size;
      nextOffsets[i] = { index: i, key, start, size, end, measured };
      nextIndexByKey.set(key, i);
      cursor = end + (i + 1 < count ? gap : 0);
    }

    offsets = nextOffsets;
    indexByKey = nextIndexByKey;
    totalHeight = count > 0 ? nextOffsets[count - 1].end + paddingEnd : paddingStart + paddingEnd;
    pruneMeasuredIfNeeded();
    return getLayout();
  }

  function updateMeasuredSize(
    keyOrIndex: string | number,
    measuredSize: number,
    minDelta = 0.5,
  ): MeasuredSizeUpdate | null {
    if (!Number.isFinite(measuredSize) || measuredSize < 0) return null;
    const index = resolveIndex(keyOrIndex);
    if (index < 0) return null;

    const item = offsets[index];
    const oldSize = item.size;
    const itemStart = item.start;
    const delta = measuredSize - oldSize;
    const safeMinDelta = Math.max(0, Number.isFinite(minDelta) ? minDelta : 0.5);

    if (item.measured && Math.abs(delta) < safeMinDelta) {
      return {
        changed: false,
        index,
        key: item.key,
        itemStart,
        oldSize,
        newSize: oldSize,
        delta: 0,
        totalHeight,
      };
    }

    measuredSizes.set(item.key, measuredSize);

    if (Math.abs(delta) < safeMinDelta) {
      // First measurement closely matched estimate: cache it without shifting layout
      if (!item.measured) {
        const nextOffsets = offsets.slice();
        nextOffsets[index] = { ...item, measured: true };
        offsets = nextOffsets;
      }
      return {
        changed: false,
        index,
        key: item.key,
        itemStart,
        oldSize,
        newSize: oldSize,
        delta: 0,
        totalHeight,
      };
    }

    const nextOffsets = offsets.slice();
    nextOffsets[index] = { ...item, size: measuredSize, measured: true };
    recomputeFrom(index, nextOffsets);

    return {
      changed: true,
      index,
      key: item.key,
      itemStart,
      oldSize,
      newSize: measuredSize,
      delta,
      totalHeight,
    };
  }

  function updateMeasuredSizesBatch(
    entries: readonly MeasuredSizeBatchEntry[],
    batchOptions?: {
      minDelta?: number;
      prevScrollTop?: number;
      epsilon?: number;
      isAnchored?: boolean;
    },
  ): MeasuredSizeBatchResult {
    if (entries.length === 0 || offsets.length === 0) {
      return { changedCount: 0, scrollDelta: 0, updates: [], totalHeight };
    }

    const safeMinDelta = Math.max(0, Number.isFinite(batchOptions?.minDelta) ? batchOptions!.minDelta! : 0.5);
    const prevScrollTop = batchOptions?.prevScrollTop;
    const epsilon = batchOptions?.epsilon ?? 1;
    const isAnchored = batchOptions?.isAnchored ?? false;

    // Deduplicate by index (last entry wins within the same batch)
    const pendingByIndex = new Map<number, number>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!Number.isFinite(entry.size) || entry.size < 0) continue;
      const idx =
        entry.key !== undefined
          ? resolveIndex(entry.key)
          : entry.index !== undefined
            ? resolveIndex(entry.index)
            : -1;
      if (idx >= 0) pendingByIndex.set(idx, entry.size);
    }

    if (pendingByIndex.size === 0) {
      return { changedCount: 0, scrollDelta: 0, updates: [], totalHeight };
    }

    const sortedIndexes = Array.from(pendingByIndex.keys()).sort((a, b) => a - b);
    const updates: MeasuredSizeUpdate[] = [];
    let changedCount = 0;
    let minChangedIndex = offsets.length;
    let scrollDelta = 0;
    let nextOffsets: VirtualItemOffset[] | null = null;

    // Evaluate above-viewport compensation against pre-batch geometry so multiple
    // simultaneous above-viewport resizes accumulate accurately without cascading drift.
    for (let i = 0; i < sortedIndexes.length; i++) {
      const idx = sortedIndexes[i];
      const measuredSize = pendingByIndex.get(idx)!;
      const item = offsets[idx];
      const oldSize = item.size;
      const itemStart = item.start;
      const delta = measuredSize - oldSize;

      if (Math.abs(delta) < safeMinDelta) {
        if (!item.measured) {
          measuredSizes.set(item.key, measuredSize);
          if (!nextOffsets) nextOffsets = offsets.slice();
          nextOffsets[idx] = { ...item, measured: true };
        }
        continue;
      }

      if (prevScrollTop !== undefined) {
        scrollDelta += computeAboveViewportScrollDelta({
          prevScrollTop,
          itemStart,
          oldSize,
          newSize: measuredSize,
          epsilon,
          isAnchored,
        });
      }

      measuredSizes.set(item.key, measuredSize);
      if (!nextOffsets) nextOffsets = offsets.slice();
      nextOffsets[idx] = { ...item, size: measuredSize, measured: true };
      changedCount += 1;
      if (idx < minChangedIndex) minChangedIndex = idx;

      updates.push({
        changed: true,
        index: idx,
        key: item.key,
        itemStart,
        oldSize,
        newSize: measuredSize,
        delta,
        totalHeight,
      });
    }

    if (changedCount > 0 && nextOffsets) {
      recomputeFrom(minChangedIndex, nextOffsets);
      for (let i = 0; i < updates.length; i++) {
        updates[i].totalHeight = totalHeight;
      }
    } else if (nextOffsets) {
      offsets = nextOffsets;
    }

    return { changedCount, scrollDelta, updates, totalHeight };
  }

  function invalidateMeasured(keys?: readonly string[]): void {
    if (!keys) {
      clearMeasured();
      return;
    }
    let nextOffsets: VirtualItemOffset[] | null = null;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      measuredSizes.delete(key);
      const idx = indexByKey.get(key);
      if (idx !== undefined && offsets[idx]?.measured) {
        if (!nextOffsets) nextOffsets = offsets.slice();
        nextOffsets[idx] = { ...offsets[idx], measured: false };
      }
    }
    if (nextOffsets) {
      offsets = nextOffsets;
    }
  }

  function clearMeasured(): void {
    measuredSizes.clear();
    let changed = false;
    const nextOffsets = offsets.map((item) => {
      if (!item.measured) return item;
      changed = true;
      return { ...item, measured: false };
    });
    if (changed) {
      offsets = nextOffsets;
    }
  }

  function reset(): void {
    measuredSizes.clear();
    offsets = [];
    indexByKey = new Map();
    totalHeight = paddingStart + paddingEnd;
  }

  return {
    syncItems,
    updateMeasuredSize,
    updateMeasuredSizesBatch,
    invalidateMeasured,
    clearMeasured,
    reset,
    getLayout,
    getOffset: (index: number) => offsets[index],
    getOffsetByKey: (key: string) => {
      const idx = indexByKey.get(key);
      return idx !== undefined ? offsets[idx] : undefined;
    },
    getIndexByKey: (key: string) => indexByKey.get(key) ?? -1,
    getMeasuredSize: (key: string) => measuredSizes.get(key),
    getMeasuredCount: () => measuredSizes.size,
  };
}
