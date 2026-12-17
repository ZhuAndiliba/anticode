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

const gitBinaryPlaceholder = "[二进制文件，暂不支持文本差异预览]";
const firstLineAdded = { originalStartLineNumber: 0, originalEndLineNumber: 0, modifiedStartLineNumber: 1, modifiedEndLineNumber: 1 };
const firstLineRemoved = { originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 0, modifiedEndLineNumber: 0 };
const firstLineReplaced = { originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 1, modifiedEndLineNumber: 1 };

test("Git binary placeholders cannot be quoted from either side of a hunk", () => {
  assert.equal(diffQuestion("asset", "", gitBinaryPlaceholder, firstLineAdded), undefined);
  assert.equal(diffQuestion("asset", gitBinaryPlaceholder, "", firstLineRemoved), undefined);
  assert.equal(diffQuestion("asset", "text", gitBinaryPlaceholder, firstLineReplaced), undefined);
  assert.equal(diffQuestion("asset", gitBinaryPlaceholder, "text", firstLineReplaced), undefined);
});

test("text can still be quoted when one side is empty", () => {
  assert.equal(diffQuestion("a.txt", "", "text", firstLineAdded), "a.txt#L1\n@@ -1,0 +1,1 @@\n+ text");
  assert.equal(diffQuestion("a.txt", "text", "", firstLineRemoved), "a.txt#L1\n@@ -1,1 +1,0 @@\n- text");
});

test("the marker is not special when it is only part of the file content", () => {
  const quote = diffQuestion("a.txt", "", `${gitBinaryPlaceholder}\n`, firstLineAdded);
  assert.equal(quote?.split("\n")[2], `+ ${gitBinaryPlaceholder}`);
});
