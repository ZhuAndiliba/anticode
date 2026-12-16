import assert from "node:assert/strict";
import test from "node:test";
import { assignBerths, berthPosition } from "./swarm-berths.ts";

test("workers keep their berth through reorder, removal and replacement", () => {
  const first = assignBerths(["a", "b", "c"], new Map());
  const reordered = assignBerths(["c", "a", "b"], first);
  for (const id of first.keys()) assert.equal(reordered.get(id), first.get(id));
  const replaced = assignBerths(["c", "new", "a"], reordered);
  assert.equal(replaced.get("a"), first.get("a"));
  assert.equal(replaced.get("c"), first.get("c"));
  assert.equal(replaced.get("new"), first.get("b"));
  assert.equal(replaced.has("b"), false);
});

test("idle teams have separate places, leaving the doorway and tree clear", () => {
  const slots = assignBerths(Array.from({ length: 60 }, (_, i) => String(i)), new Map());
  const points = [...slots.values()].map(berthPosition);
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    assert.ok(Math.hypot(a.x, a.z) >= 1.6, "do not crowd the hive");
    assert.ok(Math.hypot(a.x - 3.36, a.z + 1.4) > 1.1, "keep the tree clear");
    assert.ok(a.x ** 2 / 5.04 ** 2 + a.z ** 2 / 3.64 ** 2 < 0.85, "remain over the meadow");
    for (let j = 0; j < i; j++) {
      const b = points[j];
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) >= 1.19, "no overlapping berth volumes");
    }
  }
});
