import type {
  ComposerImageAttachment,
  ComposerQuoteAttachment,
  PastedTextCapsule,
} from "../components/ChatComposer";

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

export function takeFailedComposerDraft(
  drafts: readonly FailedComposerDraft[],
  id: string,
  current: ComposerDraft,
) {
  if (hasComposerDraftContent(current)) return;
  const index = drafts.findIndex((draft) => draft.id === id);
  if (index < 0) return;
  return { draft: drafts[index], remaining: drafts.filter((_, i) => i !== index) };
}
