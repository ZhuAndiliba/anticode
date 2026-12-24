import assert from "node:assert/strict";
import test from "node:test";
import { reconcileSnapshotMessages, replaceMessagePatch } from "./chatMerge.ts";

test("reuses identical historical message references and replaces only changed or appended turns", () => {
  const m0 = { role: "you", text: "Hello", stepIndex: 0 };
  const m1 = {
    role: "assistant",
    text: "World",
    segments: [{ kind: "text", text: "World" }],
    toolCount: 1,
  };
  const prev = [m0, m1];

  const nextSamePrefix = [
    { role: "you", text: "Hello", stepIndex: 0 },
    {
      role: "assistant",
      text: "World",
      segments: [{ kind: "text", text: "World" }],
      toolCount: 1,
    },
    { role: "you", text: "Follow-up", stepIndex: 3 },
  ];

  const merged = reconcileSnapshotMessages(prev, nextSamePrefix);
  assert.equal(merged.length, 3);
  assert.equal(merged[0], m0);
  assert.equal(merged[1], m1);
  assert.equal(merged[2], nextSamePrefix[2]);

  const nextEdited = [
    { role: "you", text: "Hello", stepIndex: 0 },
    {
      role: "assistant",
      text: "World updated",
      segments: [{ kind: "text", text: "World updated" }],
      toolCount: 1,
    },
  ];
  const mergedEdited = reconcileSnapshotMessages(prev, nextEdited);
  assert.equal(mergedEdited[0], m0);
  assert.notEqual(mergedEdited[1], m1);
  assert.equal(mergedEdited[1].text, "World updated");
});

test("clears wire fields the backend omitted so a store merge cannot keep stale ones", () => {
  const prev = {
    role: "assistant",
    text: "old",
    cancelled: true,
    activities: [{ kind: "tool", text: "ls" }],
    segments: [{ kind: "text", text: "old" }],
    toolCount: 2,
  };
  const next = { role: "assistant", text: "new", segments: [{ kind: "text", text: "new" }] };
  const patch = replaceMessagePatch(prev, next);
  assert.deepEqual(patch, { ...next, activities: undefined, toolCount: undefined });
  assert.ok("activities" in patch && "toolCount" in patch);
  assert.ok(!("cancelled" in patch));

  const unchangedShape = { role: "assistant", text: "newer", segments: [] };
  assert.equal(replaceMessagePatch(next, unchangedShape), unchangedShape);
  assert.equal(replaceMessagePatch(undefined, next), next);
});

test("reconcileSnapshotMessages detects image path changes even when dataUrl is empty", () => {
  const prev = [
    {
      role: "you",
      text: "[Image #1] check",
      images: [{ index: 1, name: "a.jpg", mimeType: "image/jpeg", dataUrl: "", path: "/tmp/a.jpg" }],
    },
  ];
  const same = [
    {
      role: "you",
      text: "[Image #1] check",
      images: [{ index: 1, name: "a.jpg", mimeType: "image/jpeg", dataUrl: "", path: "/tmp/a.jpg" }],
    },
  ];
  const changed = [
    {
      role: "you",
      text: "[Image #1] check",
      images: [{ index: 1, name: "a.jpg", mimeType: "image/jpeg", dataUrl: "", path: "/tmp/b.jpg" }],
    },
  ];
  assert.equal(reconcileSnapshotMessages(prev, same)[0], prev[0]);
  assert.notEqual(reconcileSnapshotMessages(prev, changed)[0], prev[0]);
});
