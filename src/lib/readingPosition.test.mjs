import assert from "node:assert/strict";
import test from "node:test";
import { childReadingFolds, messageReadingIds, readingScrollPlan, visitConversation } from "./readingPosition.ts";

test("reading IDs survive prepending earlier turns and streaming new text", () => {
  const user = { role: "you", stepIndex: 8, text: "next question" };
  const assistant = { role: "assistant", text: "answer" };
  const before = messageReadingIds([user, assistant]);
  const after = messageReadingIds([
    { role: "you", stepIndex: 1 },
    { role: "assistant" },
    user,
    { ...assistant, text: "answer keeps growing" },
    { role: "error", stepIndex: 12 },
  ]);
  assert.deepEqual(after.slice(2, 4), before);
  assert.equal(new Set(after).size, after.length);
});

test("explicit jumps win over a saved anchor, which keeps its offset after older rows grow", () => {
  const position = { kind: "anchor", anchor: { id: "assistant:8:0", offset: -30 } };
  const offsets = new Map([["assistant:8:0", 90], ["you:3", 44]]);
  const offsetOf = (id) => offsets.get(id);
  assert.deepEqual(readingScrollPlan(position, "you:3", offsetOf, 500), { delta: 44, jumped: true });
  assert.deepEqual(readingScrollPlan(position, undefined, offsetOf, 500), { delta: 120 });
  assert.equal(readingScrollPlan(position, undefined, () => undefined, 500), undefined);
  assert.deepEqual(readingScrollPlan({ kind: "bottom" }, undefined, offsetOf, 500), { delta: 500 });
});

test("long response following stops exactly when the prompt can reach the top", () => {
  const position = { kind: "prompt", id: "you:8" };
  assert.deepEqual(readingScrollPlan(position, undefined, () => 120, 80), { delta: 80 });
  assert.deepEqual(readingScrollPlan(position, undefined, () => 40, 40), { delta: 40, stopAtPrompt: true });
  assert.deepEqual(readingScrollPlan(position, undefined, () => 40, 100), { delta: 40, stopAtPrompt: true });
});

test("a visit after Back discards forward entries without losing the current target", () => {
  const conversation = (cascade) => ({ host: "local", project: "/work", cascade });
  const [a, b, c, d] = ["a", "b", "c", "d"].map(conversation);
  assert.deepEqual(visitConversation([a, b, c], 1, b, d), { locations: [a, b, d], index: 2 });
  assert.deepEqual(visitConversation([], -1, a, b), { locations: [a, b], index: 1 });
});

test("recreating fold controls retains state without leaking between blocks", () => {
  const values = new Map();
  const scope = { read: (key) => values.get(key) ?? false, write: (key, value) => values.set(key, value) };
  childReadingFolds(scope, "block:0").write("code", true);
  assert.equal(childReadingFolds(scope, "block:0").read("code"), true);
  assert.equal(childReadingFolds(scope, "block:1").read("code"), false);
});
