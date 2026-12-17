import assert from "node:assert/strict";
import test from "node:test";
import { findConversationBodyHit } from "./conversationSearch.ts";
import { messageReadingIds } from "./readingPosition.ts";

test("a body hit carries the stable reading ID, trimmed query, and surrounding text", () => {
  const messages = [
    { role: "you", stepIndex: 4, text: "inspect output" },
    { role: "assistant", stepIndex: 5, text: "", segments: [
      { kind: "task", title: "Build output", output: "…\nUnexpected Token at line 18\n…" },
    ] },
  ];
  const hit = findConversationBodyHit(messages, messageReadingIds(messages), " unexpected token ");
  assert.equal(hit.messageId, "assistant:5");
  assert.equal(hit.index, 1);
  assert.equal(hit.query, "unexpected token");
  assert.match(hit.snippet, /Unexpected Token at line 18/);
});

test("resolving a hit prefers its original row after loading older messages", () => {
  const messages = [
    { role: "you", stepIndex: 1, text: "target" },
    { role: "assistant", stepIndex: 8, text: "same target" },
  ];
  const ids = messageReadingIds(messages);
  assert.equal(findConversationBodyHit(messages, ids, "target", "assistant:8")?.index, 1);
  assert.equal(findConversationBodyHit(messages, ids, "vanished", "assistant:8"), undefined);
});
