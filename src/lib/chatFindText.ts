export type ChatFindTextSlice = { start: number; end: number };

export type ChatFindHitAnchor<Scope, Source> = ChatFindTextSlice & {
  scope: Scope;
  scopeId?: string;
  source: Source;
  sourceText: string;
  line: string;
  column: number;
};

function rebasedHitStart(before: ChatFindTextSlice, oldText: string, newText: string): number {
  // Prefer an unchanged prefix (the usual streaming append), then an unchanged
  // suffix if an edit before the hit moved it. Don't guess inside a rewrite.
  if (newText.startsWith(oldText.slice(0, before.end))) return before.start;
  if (newText.endsWith(oldText.slice(before.start))) return before.start + newText.length - oldText.length;
  return -1;
}

export function chatFindActiveIndex<Scope, Source>(
  previous: readonly ChatFindHitAnchor<Scope, Source>[],
  current: readonly ChatFindHitAnchor<Scope, Source>[],
  previousIndex: number,
): number {
  if (!current.length) return -1;
  const hit = previous[previousIndex];
  if (!hit) return 0;
  const sameScope = (candidate: ChatFindHitAnchor<Scope, Source>) =>
    candidate.scope === hit.scope && candidate.scopeId === hit.scopeId;
  const sameSource = current.findIndex((candidate) => sameScope(candidate) && candidate.source === hit.source &&
    candidate.start === rebasedHitStart(hit, hit.sourceText, candidate.sourceText) &&
    candidate.end - candidate.start === hit.end - hit.start);
  if (sameSource >= 0) return sameSource;

  // A Markdown rerender may replace the text nodes while keeping their message
  // mounted. Only use the line as an anchor if it singles out one hit both times.
  const sameLine = (candidate: ChatFindHitAnchor<Scope, Source>) =>
    sameScope(candidate) && candidate.line === hit.line && candidate.column === hit.column;
  if (previous.filter(sameLine).length === 1) {
    const index = current.findIndex(sameLine);
    if (index >= 0 && !current.some((candidate, i) => i !== index && sameLine(candidate))) return index;
  }
  // The old hit was hidden or removed (or cannot be distinguished from repeats).
  return Math.min(previousIndex, current.length - 1);
}

/** Keeps UTF-16 offsets into the original text, including across CRLF. */
export function* chatFindLineSlices(text: string): Generator<ChatFindTextSlice> {
  let start = 0;
  for (const newline of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    yield { start, end: newline.index };
    start = newline.index + newline[0].length;
  }
  yield { start, end: text.length };
}

export function chatFindLiteral(query: string, caseSensitive: boolean): RegExp {
  // Unicode case-insensitive regex matching reports offsets in the original
  // string; lowercasing can change the length (e.g. İ -> i + combining dot).
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "gu" : "giu");
}

type MatchSlice = ChatFindTextSlice & { part: number };

/** Yields each non-overlapping literal hit as offsets within its inline parts. */
export function* chatFindMatchSlices(parts: readonly string[], literal: RegExp): Generator<MatchSlice[]> {
  literal.lastIndex = 0;
  const text = parts.join("");
  let part = 0;
  let offset = 0;
  for (let hit = literal.exec(text); hit; hit = literal.exec(text)) {
    const start = hit.index;
    const end = start + hit[0].length;
    if (start === end) return;
    const slices: MatchSlice[] = [];
    while (part < parts.length && offset < end) {
      const next = offset + parts[part].length;
      const from = Math.max(start, offset);
      const to = Math.min(end, next);
      if (from < to) slices.push({ part, start: from - offset, end: to - offset });
      if (next > end) break;
      offset = next;
      part += 1;
    }
    yield slices;
  }
}
