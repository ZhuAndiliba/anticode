import type { ComposerDraft } from "./composerDraft";

export type ComposerHistoryCursor = {
  index: number;
  original: ComposerDraft;
};

export function moveComposerHistory(
  prompts: readonly (string | ComposerDraft)[],
  cursor: ComposerHistoryCursor | undefined,
  current: ComposerDraft,
  direction: -1 | 1,
): { draft: ComposerDraft; cursor?: ComposerHistoryCursor } | undefined {
  const index = (cursor?.index ?? prompts.length) + direction;
  if (index < 0 || index > prompts.length || (!cursor && direction === 1)) return;
  if (index === prompts.length && cursor) return { draft: cursor.original };
  const prompt = prompts[index];
  if (prompt === undefined) return;
  return {
    draft: typeof prompt === "string" ? { rawText: prompt, images: [], quotes: [], pastedBlocks: [] } : prompt,
    cursor: { index, original: cursor?.original ?? current },
  };
}
