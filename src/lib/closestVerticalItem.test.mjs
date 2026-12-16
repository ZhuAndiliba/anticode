import assert from "node:assert/strict";
import test from "node:test";
import { closestVerticalItem } from "./closestVerticalItem.ts";

test("chooses the containing row, or the nearest row in a gap", () => {
  const rows = [{ top: 10, bottom: 30 }, { top: 40, bottom: 90 }, { top: 105, bottom: 110 }];
  const find = (y) => closestVerticalItem(rows.length, y, (i) => rows[i]);
  assert.deepEqual([0, 30, 35, 36, 89, 105, 120].map(find), [0, 0, 0, 1, 1, 2, 2]);
  assert.equal(closestVerticalItem(0, 0, () => assert.fail()), -1);
});

test("reads logarithmically many row bounds", () => {
  let reads = 0;
  const selected = closestVerticalItem(520, 637, (i) => {
    reads++;
    return { top: i * 3, bottom: i * 3 + 2 };
  });
  assert.equal(selected, 212);
  assert.ok(reads <= 12);
});
