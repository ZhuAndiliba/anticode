import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildNativeSyncKey,
  computeNativeVisibility,
  isRenderableNativeRect,
  normalizeNativeSyncPayload,
  rectsOverlap,
} from "./browserNativeOverlay.ts";

describe("browserNativeOverlay", () => {
  it("detects intersecting and non-intersecting rectangles accurately", () => {
    const stage = { x: 420, y: 80, width: 640, height: 600 };
    // Popup inside left chat pane does NOT obstruct right browser stage
    assert.equal(rectsOverlap(stage, { x: 40, y: 120, width: 220, height: 180 }), false);
    // Touching edge only does not overlap
    assert.equal(rectsOverlap(stage, { x: 200, y: 80, width: 220, height: 300 }), false);
    // Overflow menu overlapping top-right of stage DOES overlap
    assert.equal(rectsOverlap(stage, { x: 920, y: 60, width: 180, height: 220 }), true);
    // Full-screen modal backdrop overlaps
    assert.equal(rectsOverlap(stage, { x: 0, y: 0, width: 1200, height: 800 }), true);
  });

  it("validates renderable viewport rectangles", () => {
    assert.equal(isRenderableNativeRect({ x: 100, y: 60, width: 400, height: 300 }), true);
    assert.equal(isRenderableNativeRect({ x: 100, y: 60, width: 20, height: 300 }), false);
    assert.equal(isRenderableNativeRect({ x: Number.NaN, y: 0, width: 400, height: 300 }), false);
    assert.equal(isRenderableNativeRect(null), false);
  });

  it("computes native visibility with overlay, engine mode, and document state guards", () => {
    const stageRect = { x: 300, y: 80, width: 700, height: 500 };
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "native",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: false,
      }),
      true,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "chrome",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: false,
      }),
      false,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "native",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: true,
      }),
      false,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: false,
        engineMode: "native",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: false,
      }),
      false,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "native",
        hasActiveTab: false,
        stageRect,
        hasBlockingOverlay: false,
      }),
      false,
    );
    assert.equal(
      computeNativeVisibility({
        panelVisible: true,
        engineMode: "native",
        hasActiveTab: true,
        stageRect,
        hasBlockingOverlay: false,
        documentHidden: true,
      }),
      false,
    );
  });

  it("normalizes rounded logical bounds and deduplication keys", () => {
    const payload = normalizeNativeSyncPayload(
      { x: 312.6, y: 74.2, width: 640.4, height: 499.8 },
      true,
    );
    assert.deepEqual(payload, { x: 313, y: 74, width: 640, height: 500, visible: true });
    assert.equal(buildNativeSyncKey(payload), "1:313,74,640x500");

    const hidden = normalizeNativeSyncPayload(null, true);
    assert.equal(hidden.visible, false);
    assert.equal(buildNativeSyncKey(hidden), "0:0,0,0x0");
  });
});
