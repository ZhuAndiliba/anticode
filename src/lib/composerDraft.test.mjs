import assert from "node:assert/strict";
import test from "node:test";
import { snapshotComposerDraft, takeFailedComposerDraft } from "./composerDraft.ts";

const emptyDraft = { rawText: "", images: [], quotes: [], pastedBlocks: [] };

test("failed sends retain the original editable content rather than the wire text", () => {
  const draft = {
    rawText: "  before [Image #1]\n[Quote #1] after  ",
    images: [{ id: "image", index: 1, name: "a.png", mimeType: "image/png", base64: "AA==", previewUrl: "data:" }],
    quotes: [{ id: "quote", index: 1, text: "quoted content" }],
    pastedBlocks: [{ id: "paste", index: 1, text: "long log", charCount: 8, lineCount: 1 }],
    text: "serialized wire text",
  };
  const failed = snapshotComposerDraft("first", draft);
  const second = snapshotComposerDraft("second", { ...emptyDraft, rawText: "another failed send" });
  draft.images.splice(0);
  draft.quotes[0].text = "edited";
  draft.pastedBlocks[0].text = "edited";

  const recovered = takeFailedComposerDraft([failed, second], "first", emptyDraft);
  assert.deepEqual(recovered, {
    draft: {
      id: "first",
      rawText: "  before [Image #1]\n[Quote #1] after  ",
      images: [{ id: "image", index: 1, name: "a.png", mimeType: "image/png", base64: "AA==", previewUrl: "data:" }],
      quotes: [{ id: "quote", index: 1, text: "quoted content" }],
      pastedBlocks: [{ id: "paste", index: 1, text: "long log", charCount: 8, lineCount: 1 }],
    },
    remaining: [second],
  });
  assert.equal(takeFailedComposerDraft(recovered.remaining, "first", emptyDraft), undefined);
});

test("recovery never overwrites text or any attachment entered while dispatch was pending", () => {
  const failed = [snapshotComposerDraft("failed", { ...emptyDraft, rawText: "old draft" })];
  for (const update of [
    { rawText: "new draft" },
    { rawText: " " },
    { images: [{ id: "new-image" }] },
    { quotes: [{ id: "new-quote" }] },
    { pastedBlocks: [{ id: "new-paste" }] },
  ]) {
    const active = { ...emptyDraft, ...update };
    assert.equal(takeFailedComposerDraft(failed, "failed", active), undefined);
    assert.deepEqual(active, { ...emptyDraft, ...update });
    assert.equal(failed.length, 1);
  }
});
