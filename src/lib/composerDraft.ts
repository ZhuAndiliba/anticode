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
};

export type FailedComposerDraft = ComposerDraft & { id: string };

export function snapshotComposerDraft(id: string, draft: ComposerDraft): FailedComposerDraft {
  return {
    id,
    rawText: draft.rawText,
    images: draft.images.map((image) => ({ ...image })),
    quotes: draft.quotes.map((quote) => ({ ...quote })),
    pastedBlocks: draft.pastedBlocks.map((block) => ({ ...block })),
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
