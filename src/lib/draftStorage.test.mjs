import assert from "node:assert/strict";
import test from "node:test";
import { draftArchive, unpackDraftArchive } from "./draftStorage.ts";

test("scoped draft archives separate and restore attachment bytes in all three draft lanes", () => {
  const image = { id: "i", index: 1, name: "a.png", mimeType: "image/png", base64: "AA==", previewUrl: "data:image/png;base64,AA==" };
  const draft = { rawText: "中文", images: [image], quotes: [], pastedBlocks: [], ordered: {
    version: 1, revision: 3, parts: [{ kind: "text", text: "中文" }], selection: { start: 0, end: 2 },
  } };
  const scopes = { '["local","/project","__new__"]': {
    draft, failed: [{ ...draft, id: "failure" }], queue: [{ id: "q", text: "中文", images: [image], draft }],
  } };
  const archive = draftArchive(scopes);
  assert.equal(Object.keys(archive.images).length, 1);
  assert.doesNotMatch(JSON.stringify(archive.entries), /AA==/);
  assert.deepEqual(unpackDraftArchive(archive), scopes);
  assert.throws(() => unpackDraftArchive({ ...archive, version: 2 }), /Unsupported/);
});
