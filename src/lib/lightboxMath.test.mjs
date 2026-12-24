import assert from "node:assert/strict";
import test from "node:test";
import {
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  clampScale,
  computeCenteredScaleView,
  computeDoubleClickTargetScale,
  computeExportCanvasSpec,
  computeFitView,
  computeWheelZoomFactor,
  formatZoomPercent,
  normalizeExportFilename,
  parseSvgDimensions,
  zoomViewAtPoint,
} from "./lightboxMath.ts";

test("clampScale clamps to bounds and recovers from invalid inputs", () => {
  assert.equal(clampScale(0.05), LIGHTBOX_MIN_SCALE);
  assert.equal(clampScale(99), LIGHTBOX_MAX_SCALE);
  assert.equal(clampScale(1.5), 1.5);
  assert.equal(clampScale(Number.NaN), 1);
  assert.equal(clampScale(-2), 1);
  assert.equal(clampScale(0.5, 0.5, 4), 0.5);
  // Inverted bounds still resolve safely.
  assert.equal(clampScale(10, 4, 0.5), 4);
});

test("computeFitView shrinks oversized images and centers inside padded viewport", () => {
  const view = computeFitView(
    { width: 2000, height: 1000 },
    { width: 1096, height: 756 },
    { padding: { x: 48, top: 64, bottom: 92 } },
  );
  // Available box: 1000 x 600 -> width ratio 0.5, height ratio 0.6 -> scale 0.5.
  assert.equal(view.scale, 0.5);
  assert.equal(view.x, 48);
  assert.equal(view.y, 64 + (600 - 500) / 2);
});

test("computeFitView does not upscale raster images beyond 1x by default, but allows SVG upscaling", () => {
  const raster = computeFitView(
    { width: 200, height: 100 },
    { width: 1000, height: 800 },
  );
  assert.equal(raster.scale, 1);
  assert.equal(raster.x, 400);

  const svg = computeFitView(
    { width: 200, height: 100 },
    { width: 1000, height: 800 },
    { maxFitScale: 2.5 },
  );
  assert.equal(svg.scale, 2.5);
  assert.equal(svg.x, 250);
});

test("computeFitView and computeCenteredScaleView handle invalid or zero sizes safely", () => {
  assert.deepEqual(computeFitView({ width: 0, height: 100 }, { width: 800, height: 600 }), {
    scale: 1,
    x: 0,
    y: 0,
  });
  const centered = computeCenteredScaleView(
    { width: 400, height: 200 },
    { width: 1000, height: 600 },
    2,
    { padding: { x: 0, top: 0, bottom: 0 } },
  );
  assert.deepEqual(centered, { scale: 2, x: 100, y: 100 });
});

test("zoomViewAtPoint preserves the content coordinate under the cursor anchor", () => {
  const initial = { scale: 1, x: 120, y: 80 };
  const anchor = { x: 420, y: 260 };

  const contentXBefore = (anchor.x - initial.x) / initial.scale;
  const contentYBefore = (anchor.y - initial.y) / initial.scale;

  const zoomed = zoomViewAtPoint(initial, 2.5, anchor);
  assert.equal(zoomed.scale, 2.5);

  const contentXAfter = (anchor.x - zoomed.x) / zoomed.scale;
  const contentYAfter = (anchor.y - zoomed.y) / zoomed.scale;

  assert.ok(Math.abs(contentXAfter - contentXBefore) < 1e-9);
  assert.ok(Math.abs(contentYAfter - contentYBefore) < 1e-9);

  // Clamping at maxScale preserves exact object when scale does not change.
  const atMax = zoomViewAtPoint({ scale: LIGHTBOX_MAX_SCALE, x: 10, y: 20 }, 20, anchor);
  assert.equal(atMax.scale, LIGHTBOX_MAX_SCALE);
  assert.equal(atMax.x, 10);
  assert.equal(atMax.y, 20);
});

test("computeWheelZoomFactor zooms in on negative deltaY, zooms out on positive deltaY, and clamps extremes", () => {
  assert.equal(computeWheelZoomFactor(0), 1);
  const zoomIn = computeWheelZoomFactor(-100, 0);
  const zoomOut = computeWheelZoomFactor(100, 0);
  assert.ok(zoomIn > 1);
  assert.ok(zoomOut < 1);
  assert.ok(Math.abs(zoomIn * zoomOut - 1) < 1e-9);

  // Line mode scales by 16px per line, and huge deltas are clamped to 240.
  assert.equal(computeWheelZoomFactor(-1000, 0), computeWheelZoomFactor(-240, 0));
  assert.equal(computeWheelZoomFactor(-5, 1), computeWheelZoomFactor(-80, 0));
});

test("computeDoubleClickTargetScale toggles fit<->1x for oversized images and 1x<->2x for normal images", () => {
  // Oversized image fitted at 0.5x: double click -> 1x, double click again -> 0.5x.
  assert.deepEqual(computeDoubleClickTargetScale(0.5, 0.5), { mode: "actual", scale: 1 });
  assert.deepEqual(computeDoubleClickTargetScale(1, 0.5), { mode: "fit", scale: 0.5 });
  assert.deepEqual(computeDoubleClickTargetScale(2.5, 0.5), { mode: "fit", scale: 0.5 });

  // Normal image fitted at 1x: double click -> 2x, double click again -> 1x.
  assert.deepEqual(computeDoubleClickTargetScale(1, 1), { mode: "zoom2x", scale: 2 });
  assert.deepEqual(computeDoubleClickTargetScale(2, 1), { mode: "actual", scale: 1 });
  assert.deepEqual(computeDoubleClickTargetScale(0.6, 1), { mode: "actual", scale: 1 });
});

test("parseSvgDimensions reads viewBox first, then explicit width/height with units, else fallback", () => {
  assert.deepEqual(
    parseSvgDimensions('<svg viewBox="0 0 640 360" width="100%" height="100%"></svg>'),
    { width: 640, height: 360 },
  );
  assert.deepEqual(
    parseSvgDimensions('<svg width="420px" height="240px"></svg>'),
    { width: 420, height: 240 },
  );
  assert.deepEqual(
    parseSvgDimensions('<svg width="72pt" height="144pt"></svg>'),
    { width: 96, height: 192 },
  );
  assert.deepEqual(
    parseSvgDimensions('<svg width="100%" height="100%"></svg>', { width: 500, height: 300 }),
    { width: 500, height: 300 },
  );
});

test("computeExportCanvasSpec produces 3x padded canvas for SVG and respects maxDimension cap", () => {
  const svgSpec = computeExportCanvasSpec({ width: 400, height: 200 }, { kind: "svg" });
  assert.equal(svgSpec.scale, 3);
  assert.equal(svgSpec.canvasWidth, (400 + 48) * 3);
  assert.equal(svgSpec.canvasHeight, (200 + 48) * 3);
  assert.equal(svgSpec.drawX, 72);
  assert.equal(svgSpec.drawY, 72);

  const hugeSpec = computeExportCanvasSpec(
    { width: 5000, height: 4000 },
    { kind: "svg", maxDimension: 4096 },
  );
  assert.ok(hugeSpec.canvasWidth <= 4096);
  assert.ok(hugeSpec.canvasHeight <= 4096);

  const imgSpec = computeExportCanvasSpec({ width: 1280, height: 720 }, { kind: "image" });
  assert.equal(imgSpec.scale, 1);
  assert.equal(imgSpec.canvasWidth, 1280);
  assert.equal(imgSpec.canvasHeight, 720);
  assert.equal(imgSpec.drawX, 0);
});

test("normalizeExportFilename strips paths, unsafe characters, and old image extensions", () => {
  assert.equal(normalizeExportFilename("/Users/demo/shots/架构图.svg", "svg"), "架构图.png");
  assert.equal(normalizeExportFilename("file:///tmp/photo.jpeg?v=2#top", "image"), "photo.png");
  assert.equal(normalizeExportFilename("a:b*c?d<e>f.webp", "image"), "a-b-c.png");
  assert.equal(normalizeExportFilename("foo:bar*baz<1>.webp", "image"), "foo-bar-baz-1.png");
  assert.equal(normalizeExportFilename("...", "svg"), "diagram.png");
  assert.equal(normalizeExportFilename("", "image"), "image.png");
  assert.equal(normalizeExportFilename(null, "svg"), "diagram.png");
});

test("formatZoomPercent rounds scale cleanly", () => {
  assert.equal(formatZoomPercent(1), "100%");
  assert.equal(formatZoomPercent(0.25), "25%");
  assert.equal(formatZoomPercent(1.334), "133%");
  assert.equal(formatZoomPercent(Number.NaN), "100%");
});
