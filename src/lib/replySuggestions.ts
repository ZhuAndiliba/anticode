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
    `(?:^|[\\s,，;；:：。！？、])${escapeRegExp(needle)}(?:$|[\\s,，;；:：。！？、])`,
  );
  return boundaryRe.test(normalizedDraft);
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
