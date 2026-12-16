import assert from "node:assert/strict";
import test from "node:test";
import { honeyArc } from "./swarm-ballistics.ts";

test("a honey shell leaves the sender and lands exactly on the fixed recipient", () => {
  const from = { x: -3, y: 0.5, z: 2 }, to = { x: 4, y: 1.5, z: -2 };
  assert.deepEqual(honeyArc(from, to, 0, 2), from);
  assert.deepEqual(honeyArc(from, to, 1, 2), to);
  assert.deepEqual(honeyArc(from, to, -1, 2), from);
  assert.deepEqual(honeyArc(from, to, 2, 2), to);
  assert.deepEqual(honeyArc(from, to, 0.5, 2), { x: 0.5, y: 3, z: 0 });
});

test("trajectory stays above its chord and has constant downward acceleration", () => {
  const from = { x: 0, y: 1, z: -2 }, to = { x: 6, y: -1, z: 4 };
  const points = Array.from({ length: 21 }, (_, i) => honeyArc(from, to, i / 20, 2));
  for (let i = 1; i < 20; i++) {
    assert.ok(points[i].y > from.y + (to.y - from.y) * i / 20);
    const acceleration = points[i + 1].y - 2 * points[i].y + points[i - 1].y;
    assert.ok(Math.abs(acceleration + 0.04) < 1e-10, "must be a parabola, not a sine-wave path");
  }
});
