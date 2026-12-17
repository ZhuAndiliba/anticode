import assert from "node:assert/strict";
import test from "node:test";
import { reorderTabs, selectTreeItems, uncoveredTreeItems } from "./fileTreeSelection.ts";

test("moving editor tabs preserves identity and ignores missing or adjacent targets", () => {
  const [a, b, c] = [{ path: "a" }, { path: "b" }, { path: "c" }];
  const tabs = [a, b, c];
  assert.deepEqual(reorderTabs(tabs, a, c, true), [b, c, a]);
  assert.equal(reorderTabs(tabs, c, a, false)[0], c);
  assert.equal(reorderTabs(tabs, a, b, false), tabs);
  assert.equal(reorderTabs(tabs, a, { path: "c" }, false), tabs);
});

test("ranges follow the visible tree and additive selections keep their order", () => {
  const items = ["a", "a/file", "b", "z"].map((path) => ({ path, directory: path === "a" }));
  const [dir, child, file, last] = items;
  const selected = selectTreeItems([last], items, file, dir.path, true, true);
  assert.deepEqual(selected, [last, dir, child, file]);
  assert.deepEqual(selectTreeItems(selected, items, child, dir.path, false, true), [last, dir, file]);
  assert.deepEqual(uncoveredTreeItems([child, last, dir, last, file]), [last, dir, file]);
});
