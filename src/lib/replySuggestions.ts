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
