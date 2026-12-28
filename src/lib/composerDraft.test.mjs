import assert from "node:assert/strict";
import test from "node:test";
import { appendDraftPart, moveDraftTag, orderedDraftText, queuedComposerDraft, removeDraftRanges, sliceDraftParts, updateDraftText, updateQueuedDraft } from "./composerDraft.ts";
import { composerDraftFromMessageEdit, removeFailedComposerDraft, snapshotComposerDraft, takeFailedComposerDraft, withComposerDraftRecovery } from "./composerDraft.ts";

const emptyDraft = { rawText: "", images: [], quotes: [], pastedBlocks: [] };

test("queue edits retain multiline source and attachments separately from the send payload", () => {
  const image = { id: "i", index: 1, name: "screen.png", mimeType: "image/png", base64: "AA==", previewUrl: "data:image/png;base64,AA==" };
  const legacy = { id: "q", createdAt: 12, text: "old\nbody", dispatchFailed: true, images: [image] };
  assert.deepEqual(queuedComposerDraft(legacy), { ...emptyDraft, rawText: legacy.text, images: [image] });
  const rawText = "new\n  body [Image #1] [附件 #1]";
  const pastedBlocks = [{ id: "p", index: 1, text: "long text", charCount: 9, lineCount: 1 }];
  const parts = [
    { kind: "text", text: "new\n  body " },
    { kind: "image", id: "i", text: "[Image #1]" },
    { kind: "text", text: " " },
    { kind: "paste", id: "p", text: "[附件 #1]" },
  ];
  const ordered = { version: 1, revision: 3, parts, selection: { start: 1, end: 2 } };
  const payload = { ...emptyDraft, rawText, ordered, images: [image], pastedBlocks,
    text: `${rawText}\n\n[附件 #1]\nlong text`, effort: "medium" };
  const edited = updateQueuedDraft(legacy, payload);
  assert.deepEqual(edited, { ...legacy, text: payload.text,
    draft: { ...emptyDraft, rawText, ordered, images: [image], pastedBlocks } });
  assert.notEqual(edited.draft.ordered, ordered);
  assert.notEqual(edited.draft.images[0], image);
  assert.equal(queuedComposerDraft(edited), edited.draft);
  assert.equal(legacy.text, "old\nbody");

  const withoutImage = updateQueuedDraft(edited, { ...emptyDraft, rawText: "text", text: "text", effort: "medium" });
  assert.equal(withoutImage.images, undefined);
  assert.deepEqual(withoutImage.draft.images, []);
});

test("programmatic prompt edits preserve every inline chip and its attachment data", () => {
  const chips = [
    { kind: "file", id: "f", text: "@file" },
    { kind: "image", id: "i", text: "[Image #1]" },
    { kind: "quote", id: "q", text: "[Quote #1]" },
    { kind: "paste", id: "p", text: "[Paste #1]" },
  ];
  const original = { version: 1, revision: 2, parts: [
    { kind: "text", text: "old text " }, ...chips, { kind: "text", text: "  " },
  ], selection: { start: 0, end: 0 } };
  const draft = { ...emptyDraft, rawText: orderedDraftText(original), ordered: original,
    images: [{ id: "i" }], quotes: [{ id: "q" }], pastedBlocks: [{ id: "p" }] };
  const appended = updateDraftText(draft, draft.rawText.trimEnd() + "\n\nnew text", "append");
  const replaced = updateDraftText(draft, "new prompt", "replace");
  for (const updated of [appended, replaced]) {
    assert.deepEqual(updated.ordered.parts.filter(part => part.kind !== "text"), chips);
    assert.equal(updated.rawText, orderedDraftText(updated.ordered));
    assert.deepEqual(updated.ordered.selection, { start: updated.rawText.length, end: updated.rawText.length });
    assert.equal(updated.ordered.revision, 3);
    for (const field of ["images", "quotes", "pastedBlocks"]) assert.equal(updated[field], draft[field]);
  }
  assert.equal(appended.rawText, draft.rawText.trimEnd() + "\n\nnew text");
  assert.equal(replaced.rawText, "@file [Image #1] [Quote #1] [Paste #1] new prompt");
});

test("removeDraftRanges removes text spans while keeping surrounding inline chips intact", () => {
  const image = { kind: "image", id: "img-1", text: "[Image #1]" };
  const file = { kind: "file", id: "file-1", text: "@src/main.tsx" };
  const original = {
    version: 1,
    revision: 4,
    parts: [
      { kind: "text", text: "方案 A\n看下 " },
      file,
      { kind: "text", text: " 方案 B\n" },
      image,
    ],
    selection: { start: 0, end: 0 },
  };
  const draft = {
    ...emptyDraft,
    rawText: orderedDraftText(original),
    ordered: original,
    images: [{ id: "img-1" }],
  };
  const startB = draft.rawText.indexOf("方案 B");
  const next = removeDraftRanges(draft, [
    { start: 0, end: "方案 A\n".length },
    { start: startB - 1, end: startB + "方案 B".length },
  ]);
  assert.equal(next.rawText, "看下 @src/main.tsx\n[Image #1]");
  assert.equal(orderedDraftText(next.ordered), next.rawText);
  assert.deepEqual(next.ordered.parts.filter((part) => part.kind !== "text"), [file, image]);
  assert.equal(next.ordered.revision, 5);
  assert.deepEqual(next.ordered.selection, { start: next.rawText.length, end: next.rawText.length });
  assert.equal(next.images, draft.images);
  assert.equal(removeDraftRanges(draft, []), draft);
});

test("moving a tag preserves attachment identity and does not split adjacent tags", () => {
  const image = { kind: "image", id: "image", text: "[Image #1]" };
  const quote = { kind: "quote", id: "quote", text: "[Quote #1]" };
  const parts = [{ kind: "text", text: "ab" }, image, { kind: "text", text: "cd" }, quote];
  assert.deepEqual(moveDraftTag(parts, "image", 1), [
    { kind: "text", text: "a" }, image, { kind: "text", text: "b" }, parts[2], quote,
  ]);
  assert.deepEqual(moveDraftTag(parts, "image", 22), [parts[0], parts[2], quote, image]);
  assert.equal(moveDraftTag(parts, "image", 3), undefined);
});

test("only an explicitly inserted part binds an attachment and snapshots own their selection", () => {
  const raw = "literal [Image #1]";
  const tag = { kind: "image", id: "image", text: "[Image #1]" };
  const ordered = appendDraftPart(undefined, raw, tag);
  assert.deepEqual(sliceDraftParts(ordered.parts, 0, raw.length), [{ kind: "text", text: raw }]);
  assert.deepEqual(sliceDraftParts(ordered.parts, raw.length + 2, raw.length + 3), [tag]);
  const saved = snapshotComposerDraft("draft", { ...emptyDraft, rawText: orderedDraftText(ordered), ordered });
  ordered.selection.start = 0;
  assert.equal(saved.ordered.selection.start, saved.rawText.length);
});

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

test("discarding or recovering the last failed draft releases the empty conversation entry", () => {
  const first = snapshotComposerDraft("first", { ...emptyDraft, rawText: "one" });
  const second = snapshotComposerDraft("second", { ...emptyDraft, rawText: "two" });
  assert.deepEqual(removeFailedComposerDraft([first, second], "first"), [second]);
  assert.equal(removeFailedComposerDraft([second], "second"), undefined);
  assert.deepEqual(takeFailedComposerDraft([second], "second", emptyDraft), { draft: second, remaining: undefined });
});

test("a failed history edit keeps original whitespace and the preview and bytes of its image", () => {
  const previewUrl = "data:image/png;base64,AA==";
  const edit = composerDraftFromMessageEdit("  [Image #1]  ", [
    { index: 1, name: "edit.png", mimeType: "image/png", dataUrl: previewUrl },
  ], () => "edit-image");
  assert.deepEqual(edit, {
    ...emptyDraft,
    rawText: "  [Image #1]  ",
    images: [{ id: "edit-image", index: 1, name: "edit.png", mimeType: "image/png", base64: "AA==", previewUrl }],
    ordered: { version: 1, revision: 0, parts: [
      { kind: "text", text: "  " }, { kind: "image", id: "edit-image", text: "[Image #1]" }, { kind: "text", text: "  " },
    ], selection: { start: 14, end: 14 } },
  });
  assert.equal(composerDraftFromMessageEdit("literal [Image #1] or [Image #1]", [
    { index: 1, dataUrl: previewUrl },
  ], () => "edit-image").ordered, undefined, "never guess between duplicate historical references");
});

test("a side send retains its cleared snapshot only when cancelled, failed or rejected", async () => {
  const snapshot = snapshotComposerDraft("side", { ...emptyDraft, rawText: "  /btw question  " });
  const retained = [];
  const retain = () => retained.push(snapshot);
  assert.equal(await withComposerDraftRecovery(async () => true, retain), true);
  assert.deepEqual(retained, []);
  assert.equal(await withComposerDraftRecovery(async () => false, retain), false);
  await assert.rejects(withComposerDraftRecovery(async () => { throw new Error("disconnected"); }, retain), /disconnected/);
  assert.deepEqual(retained, [snapshot, snapshot]);
});
