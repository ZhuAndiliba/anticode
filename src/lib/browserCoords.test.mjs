import assert from "node:assert/strict";
import test from "node:test";
import {
  clientToRemotePoint,
  computeModifierMask,
  createMultiClickTracker,
  createWheelCoalescer,
  normalizeWheelDeltas,
  remotePointToCanvasCss,
  remoteRectToCanvasCss,
  sanitizeCssCursor,
} from "./browserCoords.ts";

test("clientToRemotePoint and reverse projections stay accurate under scaled desktop/mobile viewports", () => {
  const rect = { left: 100, top: 50, width: 640, height: 400 };
  const viewport = { width: 1280, height: 800 };

  assert.deepEqual(clientToRemotePoint(420, 250, rect, viewport), { x: 640, y: 400 });
  assert.deepEqual(clientToRemotePoint(50, 10, rect, viewport), { x: 0, y: 0 });
  assert.deepEqual(clientToRemotePoint(9999, 9999, rect, viewport), { x: 1279, y: 799 });

  assert.deepEqual(remotePointToCanvasCss({ x: 640, y: 400 }, rect, viewport), { x: 320, y: 200 });
  assert.deepEqual(
    remoteRectToCanvasCss({ x: 100, y: 200, width: 400, height: 100 }, rect, viewport),
    { x: 50, y: 100, width: 200, height: 50 },
  );
});

test("sanitizeCssCursor allows standard CSS cursors and rejects injection payloads", () => {
  assert.equal(sanitizeCssCursor("pointer"), "pointer");
  assert.equal(sanitizeCssCursor(" EW-RESIZE "), "ew-resize");
  assert.equal(sanitizeCssCursor("url(javascript:alert(1)), auto"), "default");
  assert.equal(sanitizeCssCursor(null), "default");
});

test("normalizeWheelDeltas converts pixel, line, and page delta modes", () => {
  assert.deepEqual(normalizeWheelDeltas(10, -20, 0, 800), { deltaX: 10, deltaY: -20 });
  assert.deepEqual(normalizeWheelDeltas(0, 3, 1, 800), { deltaX: 0, deltaY: 120 });
  assert.deepEqual(normalizeWheelDeltas(0, 1, 2, 800), { deltaX: 0, deltaY: 680 });
});

test("createWheelCoalescer accumulates rapid wheel events within a frame window", () => {
  const flushed = [];
  let scheduledCb = null;
  const coalescer = createWheelCoalescer({
    onFlush: (sample) => flushed.push(sample),
    schedule: (cb) => {
      scheduledCb = cb;
      return 1;
    },
    cancel: () => {
      scheduledCb = null;
    },
  });

  coalescer.push({ x: 10, y: 20, deltaX: 0, deltaY: 15, modifiers: 0 });
  coalescer.push({ x: 12, y: 25, deltaX: 5, deltaY: 25, modifiers: 8 });
  assert.equal(flushed.length, 0);
  scheduledCb();
  assert.deepEqual(flushed, [{ x: 12, y: 25, deltaX: 5, deltaY: 40, modifiers: 8 }]);
});

test("createMultiClickTracker detects double and triple clicks within time and distance bounds", () => {
  const tracker = createMultiClickTracker({ windowMs: 350, maxDistPx: 4 });
  assert.equal(tracker.record(100, 100, 0, 1000), 1);
  assert.equal(tracker.record(102, 101, 0, 1200), 2);
  assert.equal(tracker.record(101, 100, 0, 1400), 3);
  assert.equal(tracker.record(101, 100, 0, 1500), 3);
  // Outside time window resets to 1
  assert.equal(tracker.record(101, 100, 0, 2000), 1);
  // Different button resets to 1
  assert.equal(tracker.record(101, 100, 2, 2100), 1);
  assert.equal(computeModifierMask({ altKey: true, shiftKey: true }), 9);
});
