import assert from "node:assert/strict";
import test from "node:test";
import { parseFileLocation, terminalFileLocations, toProjectRelativePath } from "./paths.ts";

test("Quick Open parses line and column suffixes without splitting the drive prefix", () => {
  assert.deepEqual(parseFileLocation("src/file.ts:67:3"), { path: "src/file.ts", startLine: 67, column: 3 });
  assert.deepEqual(parseFileLocation("C:\\src\\file.ts:7"), { path: "C:\\src\\file.ts", startLine: 7, column: undefined });
  assert.deepEqual(parseFileLocation("C:\\src\\file.ts#L7-L10"), { path: "C:\\src\\file.ts", startLine: 7, endLine: 10 });
  assert.deepEqual(parseFileLocation("C:\\src\\file.ts"), { path: "C:\\src\\file.ts" });
  assert.deepEqual(parseFileLocation("x#L2"), { path: "x", startLine: 2, endLine: undefined });
});

test("terminal locations decode diagnostics and quoted paths without treating URLs as files", () => {
  const line = `error (src/中文.ts:17:3) "C:\\My Folder\\main.rs"#L4-L5 https://host/a.ts:12`;
  const matches = terminalFileLocations(line);
  assert.deepEqual(matches.map(({ path, startLine, column, endLine }) => [path, startLine, column, endLine]), [
    ["src/中文.ts", 17, 3, undefined],
    ["C:\\My Folder\\main.rs", 4, undefined, 5],
  ]);
  for (const match of matches) assert.equal(line.slice(match.start, match.end), match.text);
});

test("project relative path normalization rejects escapes and absolute paths without a project root", () => {
  assert.equal(toProjectRelativePath("/work/app", "/work/app/src/main.ts"), "src/main.ts");
  assert.equal(toProjectRelativePath("/work/app", "src/components/"), "src/components");
  assert.equal(toProjectRelativePath("/work/app", "/etc/passwd"), null);
  assert.equal(toProjectRelativePath("", "/etc/passwd"), null);
  assert.equal(toProjectRelativePath("/work/app", "../secret.txt"), null);
  assert.equal(toProjectRelativePath("C:\\Work\\App", "c:\\work\\app\\src\\a.ts"), "src/a.ts");
});
