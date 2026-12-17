import type { ComposerDraft } from "./composerDraft";

export type ComposerHistoryCursor = {
  index: number;
  original: ComposerDraft;
};

export function moveComposerHistory(
  prompts: readonly string[],
  cursor: ComposerHistoryCursor | undefined,
  current: ComposerDraft,
  direction: -1 | 1,
): { draft: ComposerDraft; cursor?: ComposerHistoryCursor } | undefined {
  const index = (cursor?.index ?? prompts.length) + direction;
  if (index < 0 || index > prompts.length || (!cursor && direction === 1)) return;
  if (index === prompts.length && cursor) return { draft: cursor.original };
  const rawText = prompts[index];
  if (rawText === undefined) return;
  return {
    draft: { rawText, images: [], quotes: [], pastedBlocks: [] },
    cursor: { index, original: cursor?.original ?? current },
  };
}
