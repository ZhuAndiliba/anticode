import type {
  ComposerImageAttachment,
  ComposerQuoteAttachment,
  PastedTextCapsule,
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
  const parts = ordered && orderedDraftText(ordered) === raw ? ordered.parts : [{ kind: "text", text: raw } as const];
  const sep = raw && !/\s$/.test(raw) ? " " : "";
  const end = raw.length + sep.length + part.text.length + 1;
  return {
    version: 1, revision: (ordered?.revision ?? 0) + 1,
    parts: [...parts, { kind: "text", text: sep }, part, { kind: "text", text: " " }],
    selection: { start: end, end },
  };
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

export function composerDraftFromMessageEdit(rawText: string, images: readonly MessageImage[], makeId: () => string): ComposerDraft {
  return {
    rawText,
    images: images.map((image, i) => {
      const index = image.index || i + 1;
      const previewUrl = image.dataUrl || "";
      const comma = previewUrl.indexOf(",");
      return {
        id: makeId(),
        index,
        name: image.name || `image-${index}.png`,
        mimeType: image.mimeType || "image/png",
        base64: comma >= 0 ? previewUrl.slice(comma + 1).trim() : "",
        previewUrl,
      };
    }),
    quotes: [],
    pastedBlocks: [],
  };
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
