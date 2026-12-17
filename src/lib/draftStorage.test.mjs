import assert from "node:assert/strict";
import test from "node:test";
import {
  allowExitAfterDraftSave,
  captureDraftRemoval,
  createDraftRestoreGate,
  createDraftSaveReporter,
  draftArchive,
  draftContents,
  findRestoredTemporaryCascadeId,
  unpackDraftArchive,
} from "./draftStorage.ts";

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

test("historical edit failures with the same image ID keep separate bytes", () => {
  const empty = { rawText: "", images: [], quotes: [], pastedBlocks: [] };
  const image = (name, base64, id = "history-image-1") => ({
    id, index: 1, name, mimeType: "image/png", base64, previewUrl: `data:image/png;base64,${base64}`,
  });
  const first = { ...empty, id: "failure-a", images: [image("red.png", "AA==")] };
  const second = { ...empty, id: "failure-b", images: [image("blue.png", "AQ==")] };
  const copy = { ...empty, images: [image("copy.png", "AA==", "different-tag")] };
  const scopes = {
    a: { draft: empty, failed: [first] },
    b: { draft: copy, failed: [second], queue: [{ id: "q", text: "image", images: copy.images, draft: copy }] },
  };
  const archive = draftArchive(scopes);
  assert.equal(Object.keys(archive.images).length, 2);
  assert.deepEqual(unpackDraftArchive(archive), scopes);
});

test("reads a legacy v1 archive with an ID-based image reference", () => {
  const imageRef = '["history-image-1","image/png"]';
  const image = { imageRef, id: "history-image-1", index: 1, name: "legacy.png", mimeType: "image/png" };
  const archive = { version: 1, entries: { chat: { draft: { images: [image] } } }, images: { [imageRef]: "AA==" } };
  const restored = unpackDraftArchive(archive).chat.draft.images[0];
  assert.equal(restored.id, image.id);
  assert.equal(restored.previewUrl, "data:image/png;base64,AA==");
  assert.equal(restored.base64, "AA==");
  assert.ok(!Object.hasOwn(restored, "imageRef"));
});

test("clearing a snapshot preserves new and edited drafts, queued messages and failures", () => {
  const empty = { rawText: "", images: [], quotes: [], pastedBlocks: [] };
  const draft = { ...empty, rawText: "old" };
  const queued = { id: "q", text: "old", createdAt: 1 };
  const failed = { ...draft, id: "f" };
  const remove = captureDraftRemoval({ a: { draft, queue: [queued], failed: [failed] }, b: { draft } });
  const newDraft = { ...empty, rawText: "new" };
  const editedQueue = { ...queued, text: "edited" };
  const newFailure = { ...newDraft, id: "new" };
  const current = { draft: newDraft, failed: [failed, newFailure], queue: [editedQueue] };
  assert.deepEqual(remove("a", current), { draft: newDraft, failed: [newFailure], queue: [editedQueue] });
  assert.deepEqual(remove("b", { draft }).draft, empty);
  assert.equal(remove("new-scope", current), current);
});

test("an unchanged restored draft is not dirty just because key order or empty lanes differ", () => {
  const draft = { rawText: "a", images: [], quotes: [], pastedBlocks: [] };
  const stored = { a: { draft }, b: { draft } };
  assert.equal(draftContents(stored), draftContents({ b: { draft, queue: [] }, a: { draft, failed: [] } }));
  assert.notEqual(draftContents(stored), draftContents({ a: { draft } }));
});

test("disabled storage does not permanently mark the restore gate as loaded", async () => {
  let calls = 0;
  const restore = createDraftRestoreGate(async () => ++calls > 1);
  assert.equal(await restore(), false);
  assert.equal(await restore(), true);
  assert.equal(await restore(), true);
  assert.equal(calls, 2);
});

for (const choice of ["retry", "discard", "cancel"]) {
  test(`exit save failure: ${choice}`, async () => {
    let writes = 0, closes = 0;
    await allowExitAfterDraftSave(async () => ++writes > 1 ? "saved" : "failed", async () => choice, async () => { closes++; });
    assert.equal(writes, choice === "retry" ? 2 : 1);
    assert.equal(closes, choice === "cancel" ? 0 : 1);
  });
}

test("restored temporary conversation lookup prefers isolated temp IDs and keeps legacy fallback", () => {
  assert.equal(findRestoredTemporaryCascadeId([
    JSON.stringify(["local", "/proj", "real-id"]),
    JSON.stringify(["local", "/proj", "__new__"]),
    JSON.stringify(["local", "/proj", "__new__:t2"]),
  ], "local", "/proj"), "__new__:t2");
  assert.equal(findRestoredTemporaryCascadeId([
    JSON.stringify(["local", "/proj", "__new__"]),
  ], "local", "/proj"), "__new__");
  assert.equal(findRestoredTemporaryCascadeId([
    JSON.stringify(["ssh", "/proj", "__new__:t9"]),
  ], "local", "/proj"), undefined);
  assert.equal(findRestoredTemporaryCascadeId([
    JSON.stringify(["local", "/proj", "__new__:t1"]),
    JSON.stringify(["local", "", "__new__:standalone"]),
  ], "local", ""), "__new__:standalone");
  assert.equal(findRestoredTemporaryCascadeId([
    JSON.stringify(["local", "", "__new__:standalone"]),
  ], "", ""), undefined);
});
