import assert from "node:assert/strict";
import test from "node:test";
import {
  captureVirtualReadingAnchor,
  childReadingFolds,
  createTemporaryCascadeId,
  isTemporaryCascadeId,
  messageReadingIds,
  migrateConversationNavigation,
  persistedCascadeId,
  pruneConversationNavigation,
  readingScrollIntent,
  readingScrollPlan,
  readingTailStamp,
  sentPromptPosition,
  shouldUnanchorOnUserInput,
  stableVirtualMessageKeys,
  virtualReadingOffsetOf,
  visitConversation,
} from "./readingPosition.ts";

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

test("a browser clamp after shrinking does not pause following or discard an existing anchor", () => {
  assert.equal(readingScrollIntent({ top: 1300, max: 1300 }, { top: 850, max: 850 }, false), "bottom");
  assert.equal(readingScrollIntent({ top: 900, max: 1300 }, { top: 850, max: 850 }, true), undefined);
  assert.equal(readingScrollIntent({ top: 1300, max: 1300 }, { top: 850, max: 1300 }, false), "anchor");
  assert.equal(readingScrollIntent({ top: 850, max: 1300 }, { top: 1290, max: 1300 }, true), "bottom");
  // Downward catch-up while bottom-following during streaming must never pause anchoring
  assert.equal(readingScrollIntent({ top: 1300, max: 1300 }, { top: 1360, max: 1420 }, false), undefined);
});

test("a deliberate send replaces the old anchor with the chosen follow mode", () => {
  assert.deepEqual(sentPromptPosition(false), { kind: "bottom" });
  assert.deepEqual(sentPromptPosition(true), { kind: "prompt", id: "pending-prompt" });
});

test("deleting the current conversation keeps the draft between Back and Forward destinations", () => {
  const location = (cascade) => ({ host: "local", project: "/work", cascade });
  const [a, b, c, draft] = ["a", "b", "c", ""].map(location);
  assert.deepEqual(pruneConversationNavigation([a, b, c], 2, c, "local", new Set(["c"])),
    { locations: [a, b, draft], index: 2 });
  assert.deepEqual(pruneConversationNavigation([a, b, c], 1, b, "local", new Set(["b"])),
    { locations: [a, draft, c], index: 1 });
  assert.deepEqual(pruneConversationNavigation([a, c], 1, c, "local", new Set(["c"])),
    { locations: [a, draft], index: 1 });
  assert.deepEqual(pruneConversationNavigation([a, b, a, c], 3, c, "local", new Set(["b"])),
    { locations: [a, c], index: 1 });
});

test("streamed segment growth changes the activity stamp even when message text is unchanged", () => {
  const messages = (text) => [{ role: "assistant", text: "", segments: [{ kind: "text", text }] }];
  assert.deepEqual(readingTailStamp(messages("one")), readingTailStamp(messages("one")));
  assert.notDeepEqual(readingTailStamp(messages("one")), readingTailStamp(messages("one two")));
});

test("temporary conversation IDs stay isolated from persisted cascade IDs and migrate cleanly in history", () => {
  const temp1 = createTemporaryCascadeId(() => "t1");
  const temp2 = createTemporaryCascadeId(() => "t2");
  assert.notEqual(temp1, temp2);
  assert.equal(isTemporaryCascadeId(""), true);
  assert.equal(isTemporaryCascadeId("__new__"), true);
  assert.equal(isTemporaryCascadeId(temp1), true);
  assert.equal(isTemporaryCascadeId("real-cascade-1"), false);
  assert.equal(persistedCascadeId(temp1), "");
  assert.equal(persistedCascadeId("real-cascade-1"), "real-cascade-1");

  const loc = (cascade) => ({ host: "local", project: "/work", cascade });
  const migrated = migrateConversationNavigation(
    [loc("older"), loc(temp1), loc(temp2)],
    1,
    "local",
    "/work",
    temp1,
    "real-1",
  );
  assert.deepEqual(migrated, {
    locations: [loc("older"), loc("real-1"), loc(temp2)],
    index: 1,
  });

  // Adjacent duplicate collapses cleanly without shifting index out of bounds.
  const deduped = migrateConversationNavigation(
    [loc("real-1"), loc(temp1), loc(temp2)],
    2,
    "local",
    "/work",
    temp1,
    "real-1",
  );
  assert.deepEqual(deduped, {
    locations: [loc("real-1"), loc(temp2)],
    index: 1,
  });
});

test("shouldUnanchorOnUserInput releases bottom following on upward wheel, nav keys, and scrollbar drag", () => {
  assert.equal(shouldUnanchorOnUserInput({ kind: "wheel", deltaY: -10, maxScroll: 400 }), true);
  assert.equal(shouldUnanchorOnUserInput({ kind: "wheel", deltaY: -1.5, maxScroll: 400, distToBottom: 0 }), false);
  assert.equal(shouldUnanchorOnUserInput({ kind: "wheel", deltaY: -8, maxScroll: 400, distToBottom: 0 }), true);
  assert.equal(shouldUnanchorOnUserInput({ kind: "wheel", deltaY: 12, maxScroll: 400 }), false);
  assert.equal(shouldUnanchorOnUserInput({ kind: "wheel", deltaY: -10, maxScroll: 0 }), false);

  assert.equal(shouldUnanchorOnUserInput({ kind: "keydown", key: "PageUp", maxScroll: 400 }), true);
  assert.equal(shouldUnanchorOnUserInput({ kind: "keydown", key: "ArrowUp", maxScroll: 400 }), true);
  assert.equal(shouldUnanchorOnUserInput({ kind: "keydown", key: "Home", maxScroll: 400 }), true);
  assert.equal(shouldUnanchorOnUserInput({ kind: "keydown", key: "ArrowDown", maxScroll: 400 }), false);
  assert.equal(shouldUnanchorOnUserInput({ kind: "keydown", key: "ArrowUp", maxScroll: 400, inEditable: true }), false);

  assert.equal(shouldUnanchorOnUserInput({ kind: "scrollbar-drag", maxScroll: 400 }), true);
  assert.equal(shouldUnanchorOnUserInput({ kind: "scrollbar-drag", maxScroll: 0 }), false);
});

test("captureVirtualReadingAnchor and virtualReadingOffsetOf mirror DOM anchor geometry without DOM nodes", () => {
  const offsets = [
    { key: "you:1", start: 0, end: 80 },
    { key: "assistant:1:0", start: 80, end: 260 },
    { key: "you:2", start: 260, end: 360 },
  ];
  assert.equal(captureVirtualReadingAnchor([], 0), undefined);
  assert.deepEqual(captureVirtualReadingAnchor(offsets, 0), { id: "you:1", offset: 0 });
  assert.deepEqual(captureVirtualReadingAnchor(offsets, 110), { id: "assistant:1:0", offset: -30 });
  assert.deepEqual(captureVirtualReadingAnchor(offsets, 500), { id: "you:2", offset: -240 });

  const byKey = new Map(offsets.map((o) => [o.key, o]));
  const offsetOf = virtualReadingOffsetOf((id) => byKey.get(id), 110);
  assert.equal(offsetOf("assistant:1:0"), -30);
  assert.equal(offsetOf("you:2"), 150);
  assert.equal(offsetOf("missing"), undefined);
});

test("stableVirtualMessageKeys keeps assistant turn key invariant as streaming stepIndex advances", () => {
  const step1 = stableVirtualMessageKeys([
    { role: "you", stepIndex: 10 },
    { role: "assistant", stepIndex: 11 },
  ]);
  const step2 = stableVirtualMessageKeys([
    { role: "you", stepIndex: 10 },
    { role: "assistant", stepIndex: 14 },
  ]);
  const step3 = stableVirtualMessageKeys([
    { role: "you", stepIndex: 10 },
    { role: "assistant", stepIndex: 25 },
  ]);
  assert.deepEqual(step1, ["you:10", "assistant:10:0"]);
  assert.deepEqual(step2, step1);
  assert.deepEqual(step3, step1);

  // Prepended history preserves existing keys and keeps every key unique
  const withEarlier = stableVirtualMessageKeys([
    { role: "you", stepIndex: 0 },
    { role: "assistant", stepIndex: 4 },
    { role: "you", stepIndex: 10 },
    { role: "assistant", stepIndex: 25 },
    { role: "error", stepIndex: 26 },
  ]);
  assert.deepEqual(withEarlier.slice(2, 4), step1);
  assert.equal(new Set(withEarlier).size, withEarlier.length);
});
