import assert from "node:assert/strict";
import test from "node:test";
import { diffQuestion } from "./diffQuestion.ts";

test("only the requested hunk contributes changed lines", () => {
  const change = { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 };
  const quote = diffQuestion("src/a.ts", "start\nold\nkeep\nother old", "start\nnew\nkeep\nother new", change);
  assert.equal(quote, "src/a.ts#L2\n@@ -2,1 +2,1 @@\n  start\n- old\n+ new\n  keep");
  assert.equal(diffQuestion("binary", "hello\0", "hello", change), undefined);
});

test("insertions do not turn preceding lines into deletions", () => {
  const change = { originalStartLineNumber: 1, originalEndLineNumber: 0, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 };
  assert.match(diffQuestion("a.ts", "a\nb", "a\nx\nb", change), /\n  a\n\+ x\n  b$/);
});
