import assert from "node:assert/strict";
import test from "node:test";
import { reconcileSnapshotMessages } from "./chatMerge.ts";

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
