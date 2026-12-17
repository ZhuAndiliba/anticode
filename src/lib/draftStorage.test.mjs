import assert from "node:assert/strict";
import test from "node:test";
import { createDraftRestoreGate, createDraftSaveReporter, draftArchive, unpackDraftArchive } from "./draftStorage.ts";

test("draft save failures report once until an actual save succeeds", async () => {
  let notices = 0;
  const report = createDraftSaveReporter(() => notices++);
  const fail = async () => { throw new Error("unreadable archive"); };
  await report(fail);
  await report(fail);
  await report(async () => false);
  await report(fail);
  assert.equal(notices, 1);
  await report(async () => true);
  await report(fail);
  await report(fail);
  assert.equal(notices, 2);
});

test("a failed archive read blocks writes until a shared retry restores the archive", async () => {
  let attempts = 0;
  const events = [];
  const restore = createDraftRestoreGate(async () => {
    if (++attempts === 1) throw new Error("temporarily unavailable");
    events.push("restored");
  });
  const save = () => restore().then(() => events.push("saved"));
  await assert.rejects(save(), /temporarily unavailable/);
  assert.deepEqual(events, []);
  await Promise.all([save(), save()]);
  assert.deepEqual(events, ["restored", "saved", "saved"]);
  assert.equal(attempts, 2);
});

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
