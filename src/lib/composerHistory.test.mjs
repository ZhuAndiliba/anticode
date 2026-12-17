import test from "node:test";
import assert from "node:assert/strict";
import { moveComposerHistory } from "./composerHistory.ts";

test("composer history returns the original draft including attachments", () => {
  const current = {
    rawText: "draft",
    images: [{ id: "img" }],
    quotes: [{ id: "quote" }],
    pastedBlocks: [{ id: "log" }],
  };
  const prompts = ["first", "latest"];
  assert.equal(moveComposerHistory(prompts, undefined, current, 1), undefined);
  assert.equal(moveComposerHistory([], undefined, current, -1), undefined);
  const latest = moveComposerHistory(prompts, undefined, current, -1);
  assert.deepEqual(latest.draft, { rawText: "latest", images: [], quotes: [], pastedBlocks: [] });
  const first = moveComposerHistory(prompts, latest.cursor, latest.draft, -1);
  assert.equal(first.draft.rawText, "first");
  assert.equal(moveComposerHistory(prompts, first.cursor, first.draft, -1), undefined);
  const next = moveComposerHistory(prompts, first.cursor, first.draft, 1);
  assert.equal(next.draft.rawText, "latest");
  assert.deepEqual(moveComposerHistory(prompts, next.cursor, next.draft, 1), { draft: current });
});
