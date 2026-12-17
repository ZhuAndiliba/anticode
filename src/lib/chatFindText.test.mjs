import assert from "node:assert/strict";
import test from "node:test";
import { chatFindActiveIndex, chatFindLineSlices, chatFindLiteral, chatFindMatchSlices } from "./chatFindText.ts";

function slices(parts, query, caseSensitive = false) {
  return [...chatFindMatchSlices(parts, chatFindLiteral(query, caseSensitive))]
    .map((hit) => hit.map(({ part, start, end }) => `${part}:${start}-${end}`).join(","));
}

test("line slices keep CRLF and Unicode line breaks out of inline runs", () => {
  assert.deepEqual([...chatFindLineSlices("a\r\nb\nc d")], [
    { start: 0, end: 1 },
    { start: 3, end: 4 },
    { start: 5, end: 6 },
    { start: 7, end: 8 },
  ]);
});

test("a hit spanning inline nodes maps onto every fragment once", () => {
  assert.deepEqual(slices(["const ", "x", " = 1;"], "const x"), ["0:0-6,1:0-1"]);
});

test("case folding keeps original offsets when lengths differ", () => {
  assert.deepEqual(slices(["İ"], "İ", false), ["0:0-1"]);
  assert.deepEqual(slices(["STRONG"], "strong", false), ["0:0-6"]);
  assert.deepEqual(slices(["STRONG"], "strong", true), []);
});

test("the caller splits lines first; parts of one line match contiguously", () => {
  // Callers pass one visual line per invocation (see ChatFindBar.flushLine),
  // so a needle spanning "\\n" never reaches the matcher as one line.
  assert.deepEqual(slices(["one", "two"], "one\ntwo"), []);
  assert.deepEqual(slices(["onetwo"], "one\ntwo"), []);
});

test("repeated needles and needles inside separate parts stay non-overlapping", () => {
  assert.deepEqual(slices(["abab"], "ab"), ["0:0-2", "0:2-4"]);
  assert.deepEqual(slices(["a", "b", "ab"], "ab"), ["0:0-1,1:0-1", "2:0-2"]);
});

function anchor(source, sourceText, start, scope = "message", column = start) {
  return { scope, source, sourceText, start, end: start + 2, line: sourceText, column };
}

const otherHit = anchor("other", "ab", 0, "earlier message");

test("a hit stays active when a fold or history page changes earlier results", () => {
  const hit = anchor("node", "ab + ab", 5);
  assert.equal(chatFindActiveIndex([hit], [otherHit, hit], 0), 1);
  assert.equal(chatFindActiveIndex([otherHit, hit], [hit], 1), 0);
});

test("an unchanged hit in a live text node survives append and edits before it", () => {
  const hit = anchor("node", "before ab", 7);
  const append = anchor("node", "before ab ab", 7);
  const prepend = anchor("node", "ab before ab", 10);
  assert.equal(chatFindActiveIndex([hit], [otherHit, append], 0), 1);
  assert.equal(chatFindActiveIndex([hit], [anchor("node", prepend.sourceText, 0), prepend], 0), 1);
});

test("a replacement node retains an unambiguous line hit within its mounted message", () => {
  const hit = anchor("old node", "ab + ab", 5);
  const replacement = { ...hit, source: "new node" };
  assert.equal(chatFindActiveIndex([hit], [otherHit, { ...replacement, column: 0 }, replacement], 0), 2);
  assert.equal(chatFindActiveIndex([hit], [otherHit, { ...replacement, scopeId: "another message" }], 0), 0);
});

test("hidden or indistinguishable hits fall back to the nearest remaining ordinal", () => {
  const hit = anchor("node", "ab", 0);
  const replacement = { ...hit, source: "replacement" };
  assert.equal(chatFindActiveIndex([hit], [otherHit, replacement, { ...replacement, source: "duplicate" }], 0), 0);
  assert.equal(chatFindActiveIndex([hit, { ...hit, source: "duplicate" }], [otherHit, replacement], 0), 0);
  assert.equal(chatFindActiveIndex([otherHit, hit], [otherHit], 1), 0);
  assert.equal(chatFindActiveIndex([otherHit, hit], [], 1), -1);
});
