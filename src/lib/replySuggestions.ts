export const DEFAULT_MAX_NATIVE_SUGGESTIONS = 4;
export const DEFAULT_MAX_NATIVE_SUGGESTION_LENGTH = 240;

export type ReplySuggestionSource = "auto" | "builtin" | "native";

export function normalizeReplySuggestionSource(raw: unknown): ReplySuggestionSource {
  if (typeof raw !== "string") return "auto";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "builtin" || normalized === "native" || normalized === "auto") {
    return normalized;
  }
  return "auto";
}

export type ParseNativeSuggestedUserInputOptions = {
  maxItems?: number;
  maxLength?: number;
};

export type ResolveReplySuggestionsInput = {
  enabled: boolean;
  source?: ReplySuggestionSource;
  inlineSuggestions: readonly string[];
  nativeSuggestions: readonly string[];
};

export type NativeSuggestionFetchContext = {
  showReplySuggestions: boolean;
  source?: ReplySuggestionSource;
  inlineSuggestions: readonly string[];
  pending: boolean;
  resending: boolean;
  host: string;
  cascadeId: string | null | undefined;
  lastMessageRole: string | null | undefined;
  lastMessageText: string | null | undefined;
  unsupportedHosts: ReadonlySet<string>;
  cacheKey: string;
  hasCachedValue: boolean;
  inFlightKeys?: ReadonlySet<string>;
};

export type NativeSuggestionSnapshot = {
  chatKey: string;
  messageCount: number;
  pending: boolean;
  resending: boolean;
  cascadeId?: string | null;
  lastStepIndex?: number | null;
};

function normalizeSuggestionText(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SUGGESTION_BOUNDARY_CLASS = "[\\s,，;；:：。！？、]";
const SUGGESTION_JOIN_SEP_RE = /^[,，;；:：、]$/;
const SUGGESTION_SPACE_RE = /^[ \t]$/;

/**
 * Checks whether the composer draft already contains the given suggestion
 * as a line or cleanly delimited clause (avoiding false positives like matching
 * "提交" inside "提交并推送").
 */
export function draftContainsSuggestion(draft: string, suggestion: string): boolean {
  const needle = normalizeSuggestionText(suggestion);
  if (!needle) return true;
  if (!draft.trim()) return false;

  const lines = draft.split(/\r?\n/);
  for (const line of lines) {
    if (normalizeSuggestionText(line) === needle) {
      return true;
    }
  }

  const normalizedDraft = normalizeSuggestionText(draft);
  const boundaryRe = new RegExp(
    `(?:^|${SUGGESTION_BOUNDARY_CLASS})${escapeRegExp(needle)}(?:$|${SUGGESTION_BOUNDARY_CLASS})`,
  );
  return boundaryRe.test(normalizedDraft);
}

function mergeDraftRanges(
  ranges: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  const sorted = ranges
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const range of sorted) {
    const prev = merged.at(-1);
    if (prev && range.start <= prev.end) {
      prev.end = Math.max(prev.end, range.end);
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

function findInlineSuggestionRanges(
  text: string,
  needle: string,
  offset: number,
): { start: number; end: number }[] {
  const needlePattern = needle.split(" ").map(escapeRegExp).join("\\s+");
  const inlineRe = new RegExp(
    `(?:^|${SUGGESTION_BOUNDARY_CLASS})(${needlePattern})(?=$|${SUGGESTION_BOUNDARY_CLASS})`,
    "g",
  );
  const ranges: { start: number; end: number }[] = [];
  for (let match = inlineRe.exec(text); match !== null; match = inlineRe.exec(text)) {
    const full = match[0];
    const core = match[1];
    const coreStart = match.index + full.length - core.length;
    const coreEnd = coreStart + core.length;

    let leftSpacesStart = coreStart;
    while (leftSpacesStart > 0 && SUGGESTION_SPACE_RE.test(text[leftSpacesStart - 1])) {
      leftSpacesStart--;
    }
    const hasLeftSep =
      leftSpacesStart > 0 && SUGGESTION_JOIN_SEP_RE.test(text[leftSpacesStart - 1]);
    const leftSepStart = hasLeftSep ? leftSpacesStart - 1 : leftSpacesStart;

    let rightSpacesEnd = coreEnd;
    while (rightSpacesEnd < text.length && SUGGESTION_SPACE_RE.test(text[rightSpacesEnd])) {
      rightSpacesEnd++;
    }
    const hasRightSep =
      rightSpacesEnd < text.length && SUGGESTION_JOIN_SEP_RE.test(text[rightSpacesEnd]);
    let rightSepEnd = hasRightSep ? rightSpacesEnd + 1 : rightSpacesEnd;
    if (hasRightSep) {
      while (rightSepEnd < text.length && SUGGESTION_SPACE_RE.test(text[rightSepEnd])) {
        rightSepEnd++;
      }
    }

    const leftAtLineStart = leftSpacesStart === 0 || text[leftSpacesStart - 1] === "\n" || text[leftSpacesStart - 1] === "\r";
    const rightAtLineEnd = rightSpacesEnd === text.length || text[rightSpacesEnd] === "\n" || text[rightSpacesEnd] === "\r";
    const rightSepAtLineEnd = rightSepEnd === text.length || text[rightSepEnd] === "\n" || text[rightSepEnd] === "\r";

    let start = coreStart;
    let end = coreEnd;
    if (hasRightSep) {
      start = leftAtLineStart || (rightSepAtLineEnd && !hasLeftSep) ? leftSpacesStart : coreStart;
      end = rightSepEnd;
    } else if (hasLeftSep) {
      start = leftSepStart;
      end = rightSpacesEnd;
    } else if (rightSpacesEnd > coreEnd && !rightAtLineEnd && !/[。！？]/.test(text[rightSpacesEnd])) {
      start = leftAtLineStart ? leftSpacesStart : coreStart;
      end = rightSpacesEnd;
    } else if (leftSpacesStart < coreStart) {
      start = leftSpacesStart;
      end = rightAtLineEnd ? rightSpacesEnd : coreEnd;
    } else if (rightSpacesEnd > coreEnd) {
      end = rightSpacesEnd;
    }

    if (
      start > 0 &&
      text[start - 1] === "\n" &&
      end < text.length &&
      (text[end] === "\n" || text[end] === "\r")
    ) {
      end += text[end] === "\r" && text[end + 1] === "\n" ? 2 : 1;
    }
    ranges.push({ start: offset + start, end: offset + end });
  }
  return ranges;
}

/**
 * Returns sorted, non-overlapping character ranges to remove every matching
 * occurrence of `suggestion` from `draft` while preserving surrounding text.
 */
export function findReplySuggestionRemovalRanges(
  draft: string,
  suggestion: string,
): { start: number; end: number }[] {
  const needle = normalizeSuggestionText(suggestion);
  if (!needle || !draft.trim()) return [];

  const lines: { start: number; end: number; newlineEnd: number }[] = [];
  let cursor = 0;
  while (cursor <= draft.length) {
    const lf = draft.indexOf("\n", cursor);
    if (lf === -1) {
      lines.push({ start: cursor, end: draft.length, newlineEnd: draft.length });
      break;
    }
    const end = lf > cursor && draft[lf - 1] === "\r" ? lf - 1 : lf;
    lines.push({ start: cursor, end, newlineEnd: lf + 1 });
    cursor = lf + 1;
  }

  const matchedLines = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (normalizeSuggestionText(draft.slice(lines[i].start, lines[i].end)) === needle) {
      matchedLines.add(i);
    }
  }
  if (matchedLines.size === lines.length) {
    return [{ start: 0, end: draft.length }];
  }

  const ranges: { start: number; end: number }[] = [];
  if (matchedLines.size === 0) {
    ranges.push(...findInlineSuggestionRanges(draft, needle, 0));
  } else {
    let i = 0;
    while (i < lines.length) {
      if (!matchedLines.has(i)) {
        i++;
        continue;
      }
      const first = i;
      while (i + 1 < lines.length && matchedLines.has(i + 1)) i++;
      const last = i;
      if (last < lines.length - 1) {
        ranges.push({ start: lines[first].start, end: lines[last].newlineEnd });
      } else {
        ranges.push({ start: lines[first - 1].end, end: lines[last].end });
      }
      i++;
    }

    // Also match any remaining inline occurrences inside unmatched line runs.
    let segStart: number | null = null;
    for (let j = 0; j <= lines.length; j++) {
      const unmatched = j < lines.length && !matchedLines.has(j);
      if (unmatched && segStart === null) {
        segStart = lines[j].start;
      } else if (!unmatched && segStart !== null) {
        const segEnd = lines[j - 1].end;
        ranges.push(...findInlineSuggestionRanges(draft.slice(segStart, segEnd), needle, segStart));
        segStart = null;
      }
    }
  }

  return mergeDraftRanges(ranges);
}

/**
 * Removes every matching occurrence of a reply suggestion from the draft
 * without leaving orphan delimiters or extra blank lines behind.
 */
export function removeReplySuggestion(
  draft: string,
  suggestion: string,
): { nextDraft: string; removed: boolean } {
  const ranges = findReplySuggestionRemovalRanges(draft, suggestion);
  if (ranges.length === 0) {
    return { nextDraft: draft, removed: false };
  }
  let nextDraft = "";
  let cursor = 0;
  for (const range of ranges) {
    nextDraft += draft.slice(cursor, range.start);
    cursor = range.end;
  }
  nextDraft += draft.slice(cursor);
  return { nextDraft, removed: true };
}

/**
 * Appends a reply suggestion into the composer draft without auto-sending,
 * supporting multi-select insertion on separate lines with strict deduplication.
 */
export function appendReplySuggestion(
  draft: string,
  suggestion: string,
): { nextDraft: string; added: boolean } {
  const clean = suggestion.trim();
  if (!clean) {
    return { nextDraft: draft, added: false };
  }
  if (draftContainsSuggestion(draft, clean)) {
    return { nextDraft: draft, added: false };
  }
  if (!draft.trim()) {
    return { nextDraft: clean, added: true };
  }
  const trimmedRightSpaces = draft.replace(/[ \t]+$/, "");
  const sep = trimmedRightSpaces.endsWith("\n") ? "" : "\n";
  return {
    nextDraft: `${trimmedRightSpaces}${sep}${clean}`,
    added: true,
  };
}

const LIST_BULLET_PREFIX_RE = /^(?:[-*•]\s+|\d+[.)、]\s+)/;

/**
 * Normalizes LS 2.43.0 `GetSuggestedUserInput.suggestedUserInput` into a safe,
 * deduplicated list of suggestion chips (supports single-line or multi-line
 * payloads, strips empty lines and list markers on multi-line output, and
 * guards against oversized text).
 */
export function parseNativeSuggestedUserInput(
  raw: string | null | undefined,
  options?: ParseNativeSuggestedUserInputOptions,
): string[] {
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const maxItems =
    typeof options?.maxItems === "number" && options.maxItems > 0
      ? Math.trunc(options.maxItems)
      : DEFAULT_MAX_NATIVE_SUGGESTIONS;
  const maxLength =
    typeof options?.maxLength === "number" && options.maxLength > 0
      ? Math.trunc(options.maxLength)
      : DEFAULT_MAX_NATIVE_SUGGESTION_LENGTH;

  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const isMultiLine = nonEmptyLines.length > 1;
  const seen = new Set<string>();
  const out: string[] = [];

  for (const line of nonEmptyLines) {
    const stripped = isMultiLine ? line.replace(LIST_BULLET_PREFIX_RE, "") : line;
    const clean = normalizeSuggestionText(stripped);
    if (!clean || clean.length > maxLength) continue;
    const dedupeKey = clean.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(clean);
    if (out.length >= maxItems) break;
  }

  return out;
}

/**
 * Strictly resolves final composer reply suggestions according to `source`:
 * 1. Disabled -> `[]`
 * 2. `builtin` -> inline `[next-button:...]` suggestions only
 * 3. `native` -> native LS suggestions only
 * 4. `auto` (default) -> inline first, falling back to native when inline is empty
 */
export function resolveReplySuggestions(input: ResolveReplySuggestionsInput): string[] {
  if (!input.enabled) return [];
  const source = normalizeReplySuggestionSource(input.source);
  if (source === "builtin") {
    return [...input.inlineSuggestions];
  }
  if (source === "native") {
    return [...input.nativeSuggestions];
  }
  if (input.inlineSuggestions.length > 0) {
    return [...input.inlineSuggestions];
  }
  return [...input.nativeSuggestions];
}

/**
 * Builds a deterministic cache key for native LS reply suggestion lookups.
 */
export function buildNativeSuggestionCacheKey(
  host: string,
  cascadeId: string,
  lastMsgCount: number,
  lastStepIndex?: number | null,
): string {
  const base = `${host}:${cascadeId}:${Math.max(0, Math.trunc(lastMsgCount))}`;
  if (typeof lastStepIndex === "number" && Number.isFinite(lastStepIndex) && lastStepIndex >= 0) {
    return `${base}:s${Math.trunc(lastStepIndex)}`;
  }
  return base;
}

/**
 * Decides whether the host should invoke `get_suggested_user_input` for the
 * current conversation state.
 */
export function shouldFetchNativeSuggestion(ctx: NativeSuggestionFetchContext): boolean {
  if (ctx.showReplySuggestions !== true) return false;
  const source = normalizeReplySuggestionSource(ctx.source);
  if (source === "builtin") return false;
  if (source === "auto" && ctx.inlineSuggestions.length > 0) return false;
  if (ctx.pending || ctx.resending) return false;
  if (!ctx.host.trim() || !ctx.cascadeId?.trim()) return false;
  if (ctx.lastMessageRole !== "assistant" || !ctx.lastMessageText?.trim()) return false;
  if (ctx.unsupportedHosts.has(ctx.host)) return false;
  if (!ctx.cacheKey || ctx.hasCachedValue) return false;
  if (ctx.inFlightKeys?.has(ctx.cacheKey)) return false;
  return true;
}

/**
 * Returns true if an in-flight `get_suggested_user_input` response is stale
 * and must be discarded (conversation switched, message count/step changed,
 * or conversation entered pending/resending state).
 */
export function isStaleNativeSuggestionResponse(
  reqSnapshot: NativeSuggestionSnapshot,
  currentSnapshot: NativeSuggestionSnapshot,
): boolean {
  if (currentSnapshot.pending || currentSnapshot.resending) return true;
  if (currentSnapshot.chatKey !== reqSnapshot.chatKey) return true;
  if (currentSnapshot.messageCount !== reqSnapshot.messageCount) return true;
  if (
    reqSnapshot.cascadeId !== undefined &&
    currentSnapshot.cascadeId !== undefined &&
    currentSnapshot.cascadeId !== reqSnapshot.cascadeId
  ) {
    return true;
  }
  if (
    reqSnapshot.lastStepIndex !== undefined &&
    currentSnapshot.lastStepIndex !== undefined &&
    currentSnapshot.lastStepIndex !== reqSnapshot.lastStepIndex
  ) {
    return true;
  }
  return false;
}

/**
 * Updates per-host unsupported tracking when `get_suggested_user_input`
 * returns `{ supported }`.
 */
export function recordNativeSuggestionSupport(
  unsupportedHosts: ReadonlySet<string>,
  host: string,
  supported: boolean,
): Set<string> {
  const next = new Set(unsupportedHosts);
  if (!host.trim()) return next;
  if (supported) {
    next.delete(host);
  } else {
    next.add(host);
  }
  return next;
}

/**
 * Clears per-host (or all hosts) unsupported memory when an LS restarts or
 * upgrades.
 */
export function resetNativeSuggestionHostState(
  unsupportedHosts: ReadonlySet<string>,
  host?: string,
): Set<string> {
  if (!host) return new Set();
  const next = new Set(unsupportedHosts);
  next.delete(host);
  return next;
}
