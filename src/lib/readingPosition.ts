export type ReadingAnchor = { id: string; offset: number };
export type ReadingPosition =
  | { kind: "bottom" }
  | { kind: "anchor"; anchor?: ReadingAnchor }
  | { kind: "prompt"; id: string };

export type ReadingViewport = { top: number; max: number };

export function readingScrollIntent(previous: ReadingViewport, current: ReadingViewport, paused: boolean) {
  const clampedTop = current.max < previous.max ? Math.min(previous.top, current.max) : previous.top;
  if (current.top >= current.max - 16 && (!paused || Math.abs(current.top - clampedTop) >= 1)) return "bottom";
  if (Math.abs(current.top - clampedTop) < 1) return;
  // While bottom-following, moving downward to catch up with streaming growth must never pause anchoring.
  if (!paused && current.top > clampedTop) return;
  return "anchor";
}

export function sentPromptPosition(followToPrompt: boolean): ReadingPosition {
  return followToPrompt ? { kind: "prompt", id: "pending-prompt" } : { kind: "bottom" };
}

export function messageReadingIds(messages: readonly { role: string; stepIndex?: number }[]): string[] {
  let step = "start";
  let ordinal = 0;
  return messages.map((message) => {
    if (message.stepIndex != null) {
      step = String(message.stepIndex);
      ordinal = 0;
      return `${message.role}:${step}`;
    }
    return `${message.role}:${step}:${ordinal++}`;
  });
}

/**
 * Stable virtual list keys that remain invariant while an assistant turn streams new steps
 * (whose `stepIndex` advances to the latest trajectory step on every tool/text chunk).
 * Non-assistant turns keep their stable `stepIndex`, while assistant turns anchor to the
 * preceding non-assistant step plus ordinal so DOM nodes and measured heights never reset mid-stream.
 */
export function stableVirtualMessageKeys(
  messages: readonly { role: string; stepIndex?: number }[],
): string[] {
  let step = "start";
  let ordinal = 0;
  const seen = new Map<string, number>();
  return messages.map((message) => {
    let base: string;
    if (message.role !== "assistant" && message.stepIndex != null) {
      step = String(message.stepIndex);
      ordinal = 0;
      base = `${message.role}:${step}`;
    } else {
      base = `${message.role}:${step}:${ordinal++}`;
    }
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count}`;
  });
}

export function readingScrollPlan(
  position: ReadingPosition,
  explicitId: string | undefined,
  offsetOf: (id: string) => number | undefined,
  bottom: number,
): { delta: number; jumped?: true; stopAtPrompt?: true } | undefined {
  if (explicitId) {
    const offset = offsetOf(explicitId);
    if (offset !== undefined) return { delta: offset, jumped: true };
  }
  if (position.kind === "anchor") {
    const offset = position.anchor && offsetOf(position.anchor.id);
    if (offset !== undefined && position.anchor) return { delta: offset - position.anchor.offset };
    return;
  }
  if (position.kind === "prompt") {
    const offset = offsetOf(position.id);
    if (offset !== undefined && offset <= bottom) return { delta: Math.max(0, offset), stopAtPrompt: true };
  }
  return { delta: bottom };
}

export type ConversationLocation = { host: string; project: string; cascade: string };

export const NEW_CHAT_KEY = "__new__";
export const TEMP_CHAT_PREFIX = "__new__:";

export function isTemporaryCascadeId(cascadeId: string | null | undefined): boolean {
  return !cascadeId || cascadeId === NEW_CHAT_KEY || cascadeId.startsWith(TEMP_CHAT_PREFIX);
}

export function persistedCascadeId(cascadeId: string | null | undefined): string {
  return isTemporaryCascadeId(cascadeId) ? "" : cascadeId!;
}

export function createTemporaryCascadeId(makeId: () => string): string {
  return `${TEMP_CHAT_PREFIX}${makeId()}`;
}

export function sameConversation(a: ConversationLocation, b: ConversationLocation) {
  return a.host === b.host && a.project === b.project && a.cascade === b.cascade;
}

export function visitConversation(
  locations: readonly ConversationLocation[],
  index: number,
  current: ConversationLocation,
  next: ConversationLocation,
) {
  if (!current.host) return { locations: [next], index: 0 };
  const stack = [...locations.slice(0, Math.max(0, index)), current, next].slice(-100);
  return { locations: stack, index: stack.length - 1 };
}

export function migrateConversationNavigation(
  locations: readonly ConversationLocation[],
  index: number,
  host: string,
  project: string,
  fromCascade: string,
  toCascade: string,
) {
  if (!toCascade || fromCascade === toCascade) return { locations: [...locations], index };
  const matches = (item: ConversationLocation) =>
    item.host === host && item.project === project && item.cascade === fromCascade;
  const next: ConversationLocation[] = [];
  let nextIndex = index;
  locations.forEach((item, i) => {
    const mapped = matches(item) ? { ...item, cascade: toCascade } : item;
    const prev = next.at(-1);
    if (prev && sameConversation(prev, mapped)) {
      if (i <= index) nextIndex -= 1;
      return;
    }
    next.push(mapped);
  });
  return {
    locations: next,
    index: next.length ? Math.max(0, Math.min(nextIndex, next.length - 1)) : -1,
  };
}

export function pruneConversationNavigation(
  locations: readonly ConversationLocation[],
  index: number,
  current: ConversationLocation,
  host: string,
  deleted: ReadonlySet<string>,
  replacementCascade = "",
) {
  const keep = (item: ConversationLocation) => item.host !== host || !deleted.has(item.cascade);
  const replacement = keep(current) ? current : { ...current, cascade: replacementCascade };
  const next: ConversationLocation[] = [];
  function push(item: ConversationLocation) {
    const previous = next.at(-1);
    if (!previous || !sameConversation(previous, item)) next.push(item);
  }
  locations.slice(0, Math.max(0, index)).filter(keep).forEach(push);
  if (current.host) push(replacement);
  const nextIndex = current.host ? next.length - 1 : -1;
  locations.slice(index + 1).filter(keep).forEach(push);
  return { locations: next, index: nextIndex };
}

type TailSegment =
  | { kind: "text"; text: string }
  | { kind: "tools"; summary: string; items: readonly string[] }
  | { kind: "event"; label: string; detail?: string | null }
  | { kind: "task"; output?: string | null; status: string };

export function readingTailStamp(messages: readonly {
  role: string; stepIndex?: number; text: string; toolCount?: number;
  cancelled?: boolean; segments?: readonly TailSegment[];
}[]) {
  const tail = messages.at(-1);
  const segment = tail?.segments?.at(-1);
  return [messages.length, tail?.role ?? "", tail?.stepIndex ?? -1, tail?.text.length ?? 0,
    tail?.segments?.length ?? 0, tail?.toolCount ?? 0, !!tail?.cancelled, segment?.kind ?? "",
    segment?.kind === "text" ? segment.text.length
      : segment?.kind === "tools" ? segment.summary.length + (segment.items.at(-1)?.length ?? 0)
      : segment?.kind === "event" ? segment.label.length + (segment.detail?.length ?? 0)
      : segment?.kind === "task" ? segment.output?.length ?? 0 : 0,
    segment?.kind === "tools" ? segment.items.length : 0,
    segment?.kind === "task" ? segment.status : ""];
}

export type ReadingFolds = { read: (key: string) => boolean; write: (key: string, open: boolean) => void };

export function childReadingFolds(parent: ReadingFolds | undefined, prefix: string): ReadingFolds | undefined {
  if (!parent) return;
  return {
    read: (key) => parent.read(`${prefix}/${key}`),
    write: (key, open) => parent.write(`${prefix}/${key}`, open),
  };
}

export type ReadingUnanchorInput =
  | { kind: "wheel"; deltaY: number; maxScroll: number; distToBottom?: number }
  | { kind: "keydown"; key: string; maxScroll: number; inEditable?: boolean }
  | { kind: "scrollbar-drag"; maxScroll: number };

const UNANCHOR_KEYS = new Set(["PageUp", "ArrowUp", "Home"]);

/**
 * Determine whether a direct user scroll interaction should immediately release
 * bottom-following mode (e.g. upward wheel, PageUp/ArrowUp/Home, scrollbar drag).
 */
export function shouldUnanchorOnUserInput(input: ReadingUnanchorInput): boolean {
  if (!Number.isFinite(input.maxScroll) || input.maxScroll <= 0) return false;
  if (input.kind === "wheel") {
    if (!Number.isFinite(input.deltaY) || input.deltaY >= 0) return false;
    // Ignore tiny macOS trackpad elastic-rebound jitter while sitting flush at the bottom.
    if (
      input.distToBottom !== undefined &&
      Number.isFinite(input.distToBottom) &&
      input.distToBottom <= 2 &&
      Math.abs(input.deltaY) < 4
    ) {
      return false;
    }
    return true;
  }
  if (input.kind === "keydown") {
    return !input.inEditable && UNANCHOR_KEYS.has(input.key);
  }
  return true;
}

export type VirtualReadingOffsetLike = {
  key: string;
  start: number;
  end: number;
};

/**
 * Capture a `ReadingAnchor` directly from virtualized item offsets without DOM queries.
 * Returns `{ id, offset }` where `offset = item.start - scrollTop` matches DOM
 * `row.getBoundingClientRect().top - container.getBoundingClientRect().top`.
 */
export function captureVirtualReadingAnchor(
  offsets: readonly VirtualReadingOffsetLike[],
  scrollTop: number,
): ReadingAnchor | undefined {
  if (offsets.length === 0) return undefined;
  const safeTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid].end <= safeTop) low = mid + 1;
    else high = mid;
  }
  const row = offsets[low] ?? offsets[offsets.length - 1];
  return row ? { id: row.key, offset: row.start - safeTop } : undefined;
}

/**
 * Resolve a reading ID's viewport-relative offset (`item.start - scrollTop`) from
 * a virtual layout lookup, seamlessly bridging `readingScrollPlan` to unmounted turns.
 */
export function virtualReadingOffsetOf(
  getOffsetByKey: (id: string) => { start: number } | undefined,
  scrollTop: number,
): (id: string) => number | undefined {
  const safeTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  return (id: string) => {
    const item = getOffsetByKey(id);
    return item ? item.start - safeTop : undefined;
  };
}
