import type {
  ComposerImageAttachment,
  ComposerQuoteAttachment,
  ComposerSendPayload,
  PastedTextCapsule,
  QueuedMessage,
} from "../components/ChatComposer";
import type { MessageImage } from "../components/MarkdownMessage";

export type ComposerDraft = {
  rawText: string;
  images: readonly ComposerImageAttachment[];
  quotes: readonly ComposerQuoteAttachment[];
  pastedBlocks: readonly PastedTextCapsule[];
  ordered?: OrderedDraft;
};

export type DraftSelection = { start: number; end: number };
export type DraftPart =
  | { kind: "text"; text: string }
  | { kind: "image" | "quote" | "file" | "command" | "conversation" | "paste"; id: string; text: string };
export type OrderedDraft = {
  version: 1;
  revision: number;
  parts: readonly DraftPart[];
  selection: DraftSelection;
};

export function orderedDraftText(ordered: OrderedDraft): string {
  return ordered.parts.map((part) => part.text).join("");
}

export function updateDraftText(draft: ComposerDraft, text: string, mode: "replace" | "append"): ComposerDraft {
  const previous = draft.ordered;
  const raw = draft.rawText;
  const parts = previous && orderedDraftText(previous) === raw
    ? previous.parts
    : [{ kind: "text", text: raw } as const];
  let nextParts: DraftPart[];
  if (mode === "append") {
    let prefix = 0;
    while (prefix < raw.length && raw[prefix] === text[prefix]) prefix++;
    const kept = sliceDraftParts(parts, 0, prefix);
    const keptLength = kept.reduce((length, part) => length + part.text.length, 0);
    nextParts = [...kept, { kind: "text", text: text.slice(Math.max(prefix, keptLength)) }];
  } else {
    nextParts = parts.flatMap((part): DraftPart[] => part.kind === "text" ? [] : [part, { kind: "text", text: " " }]);
    nextParts.push({ kind: "text", text });
  }
  const end = nextParts.reduce((length, part) => length + part.text.length, 0);
  const ordered: OrderedDraft = {
    version: 1, revision: (previous?.revision ?? 0) + 1, parts: nextParts, selection: { start: end, end },
  };
  return { ...draft, rawText: orderedDraftText(ordered), ordered };
}

export function removeDraftRanges(
  draft: ComposerDraft,
  ranges: readonly DraftSelection[],
): ComposerDraft {
  const valid = ranges
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (valid.length === 0) return draft;
  const previous = draft.ordered;
  const raw = draft.rawText;
  const parts = previous && orderedDraftText(previous) === raw
    ? previous.parts
    : [{ kind: "text", text: raw } as const];
  const kept: DraftPart[] = [];
  let cursor = 0;
  for (const range of valid) {
    if (range.start > cursor) {
      kept.push(...sliceDraftParts(parts, cursor, range.start));
    }
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < raw.length) {
    kept.push(...sliceDraftParts(parts, cursor, raw.length));
  }
  const nextParts: DraftPart[] = [];
  for (const part of kept) {
    const prev = nextParts.at(-1);
    if (part.kind === "text" && prev?.kind === "text") {
      nextParts[nextParts.length - 1] = { kind: "text", text: prev.text + part.text };
    } else {
      nextParts.push(part);
    }
  }
  const ordered: OrderedDraft = {
    version: 1,
    revision: (previous?.revision ?? 0) + 1,
    parts: nextParts,
    selection: { start: 0, end: 0 },
  };
  const nextRaw = orderedDraftText(ordered);
  ordered.selection = { start: nextRaw.length, end: nextRaw.length };
  return { ...draft, rawText: nextRaw, ordered };
}

export function sliceDraftParts(parts: readonly DraftPart[], start: number, end: number): DraftPart[] {
  let offset = 0;
  const selected: DraftPart[] = [];
  for (const part of parts) {
    const from = Math.max(start - offset, 0);
    const to = Math.min(end - offset, part.text.length);
    if (from < to) {
      selected.push(part.kind === "text" ? { kind: "text", text: part.text.slice(from, to) } : part);
    }
    offset += part.text.length;
  }
  return selected;
}

export function moveDraftTag(parts: readonly DraftPart[], id: string, offset: number): DraftPart[] | undefined {
  let boundary = 0;
  for (const part of parts) {
    const end = boundary + part.text.length;
    if (part.kind !== "text" && boundary < offset && offset < end) {
      offset = offset - boundary < end - offset ? boundary : end;
      break;
    }
    boundary = end;
  }
  let start = 0;
  for (const tag of parts) {
    const end = start + tag.text.length;
    if (tag.kind !== "text" && tag.id === id) {
      if (offset >= start && offset <= end) return;
      const rest = [...sliceDraftParts(parts, 0, start), ...sliceDraftParts(parts, end, Infinity)];
      const target = offset > end ? offset - tag.text.length : offset;
      return [...sliceDraftParts(rest, 0, target), tag, ...sliceDraftParts(rest, target, Infinity)];
    }
    start = end;
  }
}

export function appendDraftPart(ordered: OrderedDraft | undefined, raw: string, part: DraftPart): OrderedDraft {
  return appendDraftParts(ordered, raw, [part]);
}

export function appendDraftParts(ordered: OrderedDraft | undefined, raw: string, additions: readonly DraftPart[]): OrderedDraft {
  const parts = ordered && orderedDraftText(ordered) === raw ? ordered.parts : [{ kind: "text", text: raw } as const];
  const suffix = draftAppendSuffix(raw, additions);
  const end = raw.length + suffix.reduce((length, part) => length + part.text.length, 0);
  return {
    version: 1, revision: (ordered?.revision ?? 0) + 1,
    parts: [...parts, ...suffix], selection: { start: end, end },
  };
}

export function draftAppendSuffix(raw: string, additions: readonly DraftPart[]): DraftPart[] {
  if (!additions.length) return [];
  const sep = raw && !/\s$/.test(raw) ? " " : "";
  return [{ kind: "text", text: sep }, ...additions.flatMap((part): DraftPart[] => [part, { kind: "text", text: " " }])];
}

export type FailedComposerDraft = ComposerDraft & { id: string };

export function snapshotComposerDraft(id: string, draft: ComposerDraft): FailedComposerDraft {
  return {
    id,
    rawText: draft.rawText,
    images: draft.images.map((image) => ({ ...image })),
    quotes: draft.quotes.map((quote) => ({ ...quote })),
    pastedBlocks: draft.pastedBlocks.map((block) => ({ ...block })),
    ...(draft.ordered ? { ordered: {
      ...draft.ordered,
      parts: draft.ordered.parts.map((part) => ({ ...part })),
      selection: { ...draft.ordered.selection },
    } } : {}),
  };
}

export function hasComposerDraftContent(draft: ComposerDraft): boolean {
  return !!(draft.rawText || draft.images.length || draft.quotes.length || draft.pastedBlocks.length);
}

export function queuedComposerDraft(item: QueuedMessage): ComposerDraft {
  return item.draft ?? { rawText: item.text, images: item.images ?? [], quotes: [], pastedBlocks: [] };
}

export function updateQueuedDraft(item: QueuedMessage, payload: ComposerSendPayload): QueuedMessage {
  const { id: _id, ...draft } = snapshotComposerDraft(item.id, payload);
  return {
    ...item,
    text: payload.text.trim(),
    images: draft.images.length ? [...draft.images] : undefined,
    draft,
  };
}

export function composerDraftFromMessageEdit(rawText: string, images: readonly MessageImage[], makeId: () => string): ComposerDraft {
  const recovered = images.map((image, i) => {
    const index = image.index || i + 1;
    const previewUrl = image.dataUrl || "";
    const comma = previewUrl.indexOf(",");
    return {
      id: makeId(), index, name: image.name || `image-${index}.png`,
      mimeType: image.mimeType || "image/png",
      base64: comma >= 0 ? previewUrl.slice(comma + 1).trim() : "", previewUrl,
    };
  });
  const references = [...rawText.matchAll(/\[Image #(\d+)\]/g)];
  const counts = new Map<number, number>();
  for (const match of references) {
    const index = Number(match[1]);
    counts.set(index, (counts.get(index) ?? 0) + 1);
  }
  const parts: DraftPart[] = [];
  let cursor = 0;
  for (const match of references) {
    const index = Number(match[1]);
    if (counts.get(index) !== 1) continue;
    const candidates = recovered.filter((image) => image.index === index);
    if (candidates.length !== 1 || !candidates[0].base64) continue;
    if (match.index > cursor) parts.push({ kind: "text", text: rawText.slice(cursor, match.index) });
    parts.push({ kind: "image", id: candidates[0].id, text: match[0] });
    cursor = match.index + match[0].length;
  }
  let ordered: OrderedDraft | undefined;
  if (parts.length) {
    if (cursor < rawText.length) parts.push({ kind: "text", text: rawText.slice(cursor) });
    ordered = { version: 1, revision: 0, parts, selection: { start: rawText.length, end: rawText.length } };
  }
  return { rawText, images: recovered, quotes: [], pastedBlocks: [], ...(ordered ? { ordered } : {}) };
}

export function removeFailedComposerDraft(drafts: readonly FailedComposerDraft[], id: string) {
  const remaining = drafts.filter((draft) => draft.id !== id);
  return remaining.length > 0 ? remaining : undefined;
}

export async function withComposerDraftRecovery(
  send: () => Promise<boolean>,
  retain: () => void,
): Promise<boolean> {
  let sent = false;
  try {
    sent = await send();
    return sent;
  } finally {
    if (!sent) retain();
  }
}

export function takeFailedComposerDraft(
  drafts: readonly FailedComposerDraft[],
  id: string,
  current: ComposerDraft,
) {
  if (hasComposerDraftContent(current)) return;
  const index = drafts.findIndex((draft) => draft.id === id);
  if (index < 0) return;
  return { draft: drafts[index], remaining: removeFailedComposerDraft(drafts, id) };
}
