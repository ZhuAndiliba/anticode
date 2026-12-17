import assert from "node:assert/strict";
import test from "node:test";
import { parseFileLocation } from "./paths.ts";

test("Quick Open parses line and column suffixes without splitting the drive prefix", () => {
  assert.deepEqual(parseFileLocation("src/file.ts:67:3"), { path: "src/file.ts", startLine: 67, column: 3 });
  assert.deepEqual(parseFileLocation("C:\\src\\file.ts:7"), { path: "C:\\src\\file.ts", startLine: 7, column: undefined });
  assert.deepEqual(parseFileLocation("C:\\src\\file.ts#L7-L10"), { path: "C:\\src\\file.ts", startLine: 7, endLine: 10 });
  assert.deepEqual(parseFileLocation("C:\\src\\file.ts"), { path: "C:\\src\\file.ts" });
  assert.deepEqual(parseFileLocation("x#L2"), { path: "x", startLine: 2, endLine: undefined });
});
