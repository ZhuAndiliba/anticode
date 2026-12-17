import assert from "node:assert/strict";
import test from "node:test";
import { selectTreeItems, uncoveredTreeItems } from "./fileTreeSelection.ts";

test("ranges follow the visible tree and additive selections keep their order", () => {
  const items = ["a", "a/file", "b", "z"].map((path) => ({ path, directory: path === "a" }));
  const [dir, child, file, last] = items;
  const selected = selectTreeItems([last], items, file, dir.path, true, true);
  assert.deepEqual(selected, [last, dir, child, file]);
  assert.deepEqual(selectTreeItems(selected, items, child, dir.path, false, true), [last, dir, file]);
  assert.deepEqual(uncoveredTreeItems([child, last, dir, last, file]), [last, dir, file]);
});
