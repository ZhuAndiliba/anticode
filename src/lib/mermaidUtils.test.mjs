import assert from "node:assert/strict";
import test from "node:test";
import {
  MERMAID_MAX_CHARS,
  MERMAID_MAX_LINES,
  buildMermaidCacheKey,
  buildMermaidExportFilename,
  buildMermaidPaletteSignature,
  buildMermaidThemeVariables,
  checkMermaidGuard,
  computePngExportGeometry,
  createMermaidLruCache,
  normalizeCssColorToRgb,
  parseSvgDimensions,
  prepareSvgForExport,
  rewriteFlowchartToHorizontal,
  shouldPreferHorizontalLayout,
  shouldTryHorizontalLayout,
} from "./mermaidUtils.ts";

const LIGHT_PALETTE = {
  resolved: "light",
  bgCanvas: "rgb(255, 255, 255)",
  bgSurface: "rgb(255, 255, 255)",
  bgSubtle: "rgb(244, 244, 245)",
  textPrimary: "rgb(24, 24, 27)",
  textSecondary: "rgb(82, 82, 91)",
  borderDefault: "rgb(228, 228, 231)",
  accent: "rgb(69, 96, 245)",
  fontSans: "Inter, sans-serif",
};

const DARK_PALETTE = {
  resolved: "dark",
  bgCanvas: "rgb(20, 20, 22)",
  bgSurface: "rgb(24, 24, 27)",
  bgSubtle: "rgb(31, 31, 35)",
  textPrimary: "rgb(244, 244, 245)",
  textSecondary: "rgb(200, 200, 208)",
  borderDefault: "rgb(46, 46, 51)",
  accent: "rgb(107, 131, 255)",
  fontSans: "Inter, sans-serif",
};

test("checkMermaidGuard accepts normal diagram within limits", () => {
  const res = checkMermaidGuard("flowchart TD\n  A --> B\n  B --> C");
  assert.equal(res.ok, true);
  assert.equal(res.lines, 3);
});

test("checkMermaidGuard rejects empty or whitespace-only source", () => {
  const res = checkMermaidGuard("   \n\t  ");
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reason, "empty");
});

test("checkMermaidGuard rejects sources exceeding 200 lines", () => {
  const atLimit = Array.from({ length: MERMAID_MAX_LINES }, (_, i) => `N${i} --> N${i + 1}`).join("\n");
  assert.equal(checkMermaidGuard(atLimit).ok, true);

  const overLimit = `${atLimit}\nN200 --> N201`;
  const res = checkMermaidGuard(overLimit);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.reason, "too-many-lines");
    assert.equal(res.lines, MERMAID_MAX_LINES + 1);
  }
});

test("checkMermaidGuard rejects sources exceeding 16,000 characters", () => {
  const atLimit = "a".repeat(MERMAID_MAX_CHARS);
  assert.equal(checkMermaidGuard(atLimit).ok, true);

  const overLimit = "a".repeat(MERMAID_MAX_CHARS + 1);
  const res = checkMermaidGuard(overLimit);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.reason, "too-many-chars");
    assert.equal(res.chars, MERMAID_MAX_CHARS + 1);
  }
});

test("rewriteFlowchartToHorizontal rewrites TD, TB, default, and BT headers cleanly", () => {
  assert.equal(
    rewriteFlowchartToHorizontal("flowchart TD\n  A --> B"),
    "flowchart LR\n  A --> B",
  );
  assert.equal(
    rewriteFlowchartToHorizontal("  graph TB;\n  A --> B"),
    "  graph LR;\n  A --> B",
  );
  assert.equal(
    rewriteFlowchartToHorizontal("flowchart\n  A --> B"),
    "flowchart LR\n  A --> B",
  );
  assert.equal(
    rewriteFlowchartToHorizontal("flowchart BT\n  A --> B"),
    "flowchart RL\n  A --> B",
  );
});

test("rewriteFlowchartToHorizontal skips frontmatter, comments, and init directives without touching them", () => {
  const source = [
    "---",
    "title: flowchart TD demo",
    "---",
    "%% comment mentioning flowchart TD",
    "%%{init: {",
    "  'theme': 'base'",
    "}}%%",
    "flowchart TD %% keep TD comment",
    '  A["flowchart TD literal"] --> B["graph TB literal"]',
  ].join("\n");

  const expected = [
    "---",
    "title: flowchart TD demo",
    "---",
    "%% comment mentioning flowchart TD",
    "%%{init: {",
    "  'theme': 'base'",
    "}}%%",
    "flowchart LR %% keep TD comment",
    '  A["flowchart TD literal"] --> B["graph TB literal"]',
  ].join("\n");

  assert.equal(rewriteFlowchartToHorizontal(source), expected);
});

test("rewriteFlowchartToHorizontal ignores already horizontal or non-flowchart diagrams", () => {
  assert.equal(rewriteFlowchartToHorizontal("flowchart LR\n  A --> B"), null);
  assert.equal(rewriteFlowchartToHorizontal("graph RL\n  A --> B"), null);
  assert.equal(
    rewriteFlowchartToHorizontal('sequenceDiagram\n  Alice->>Bob: "flowchart TD"'),
    null,
  );
  assert.equal(
    rewriteFlowchartToHorizontal('pie title Demo\n  "flowchart TD" : 40'),
    null,
  );
});

test("shouldTryHorizontalLayout and shouldPreferHorizontalLayout enforce aspect/height and readability bounds", () => {
  assert.equal(shouldTryHorizontalLayout({ width: 300, height: 600 }), true);
  assert.equal(shouldTryHorizontalLayout({ width: 300, height: 420 }), false);
  assert.equal(shouldTryHorizontalLayout({ width: 400, height: 600 }), false);

  // 竖版 260x720，横版 680x240，在 760px 容器里横版明显更紧凑且不缩小
  assert.equal(
    shouldPreferHorizontalLayout(
      { width: 260, height: 720 },
      { width: 680, height: 240 },
      760,
    ),
    true,
  );

  // 横版宽 2400px 在 760px 容器里会被缩至 0.31x（文字太小），应拒绝切换
  assert.equal(
    shouldPreferHorizontalLayout(
      { width: 260, height: 720 },
      { width: 2400, height: 220 },
      760,
    ),
    false,
  );
});

test("normalizeCssColorToRgb normalizes rgb, rgba, srgb, and hex formats", () => {
  assert.equal(normalizeCssColorToRgb("rgb(12, 34, 56)", "#000"), "rgb(12, 34, 56)");
  assert.equal(normalizeCssColorToRgb("rgba(12, 34, 56, 0.5)", "#000"), "rgb(12, 34, 56)");
  assert.equal(normalizeCssColorToRgb("rgb(12 34 56 / 0.8)", "#000"), "rgb(12, 34, 56)");
  assert.equal(normalizeCssColorToRgb("color(srgb 1 0.5 0)", "#000"), "rgb(255, 128, 0)");
  assert.equal(normalizeCssColorToRgb("#fff", "#000"), "rgb(255, 255, 255)");
  assert.equal(normalizeCssColorToRgb("#4560f5", "#000"), "rgb(69, 96, 245)");
  assert.equal(normalizeCssColorToRgb("invalid", "rgb(1, 2, 3)"), "rgb(1, 2, 3)");
});

test("buildMermaidCacheKey changes when theme or custom theme accent changes", () => {
  const code = "flowchart LR\n  A --> B";
  const lightKey = buildMermaidCacheKey(code, LIGHT_PALETTE);
  const darkKey = buildMermaidCacheKey(code, DARK_PALETTE);
  const customThemeKey = buildMermaidCacheKey(code, {
    ...DARK_PALETTE,
    accent: "rgb(236, 72, 153)",
  });
  const horizontalKey = buildMermaidCacheKey(code, LIGHT_PALETTE, "horizontal");

  assert.notEqual(lightKey, darkKey);
  assert.notEqual(darkKey, customThemeKey);
  assert.notEqual(lightKey, horizontalKey);
  assert.notEqual(
    buildMermaidPaletteSignature(LIGHT_PALETTE),
    buildMermaidPaletteSignature(DARK_PALETTE),
  );

  const vars = buildMermaidThemeVariables(DARK_PALETTE);
  assert.equal(vars.darkMode, true);
  assert.equal(vars.background, DARK_PALETTE.bgCanvas);
  assert.equal(vars.primaryBorderColor, DARK_PALETTE.accent);
});

test("createMermaidLruCache evicts least recently used entry", () => {
  const cache = createMermaidLruCache(2);
  cache.set("a", 1);
  cache.set("b", 2);
  assert.equal(cache.get("a"), 1); // 刷新 a，b 变最旧
  cache.set("c", 3);

  assert.equal(cache.size, 2);
  assert.equal(cache.has("b"), false);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);
});

test("parseSvgDimensions and prepareSvgForExport handle viewBox and pixel attributes", () => {
  const svgWithViewBox = '<svg id="m1" viewBox="0 0 420.5 180" width="100%"><g/></svg>';
  assert.deepEqual(parseSvgDimensions(svgWithViewBox), { width: 420.5, height: 180 });

  const prepared = prepareSvgForExport(svgWithViewBox);
  assert.ok(prepared);
  assert.match(prepared.svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(prepared.svg, /width="421"/);
  assert.match(prepared.svg, /height="180"/);

  const svgWithAttrs = '<svg width="320px" height="200px"><rect/></svg>';
  assert.deepEqual(parseSvgDimensions(svgWithAttrs), { width: 320, height: 200 });
  const prepared2 = prepareSvgForExport(svgWithAttrs);
  assert.ok(prepared2);
  assert.match(prepared2.svg, /viewBox="0 0 320 200"/);

  assert.equal(parseSvgDimensions('<svg width="100%" height="100%"></svg>'), null);
});

test("computePngExportGeometry clamps giant diagrams to maxDimension", () => {
  const normal = computePngExportGeometry({ width: 400, height: 200 });
  assert.equal(normal.scale, 2);
  assert.equal(normal.canvasWidth, (400 + 48) * 2);
  assert.equal(normal.canvasHeight, (200 + 48) * 2);

  const giant = computePngExportGeometry(
    { width: 3200, height: 1600 },
    { scale: 2, padding: 24, maxDimension: 4096 },
  );
  assert.ok(giant.canvasWidth <= 4096);
  assert.ok(giant.canvasHeight <= 4096);
  assert.ok(giant.scale < 2);
});

test("buildMermaidExportFilename extracts diagram type after frontmatter and comments", () => {
  assert.equal(
    buildMermaidExportFilename("---\ntitle: X\n---\n%% note\nsequenceDiagram\n  A->>B: hi"),
    "mermaid-sequencediagram.png",
  );
  assert.equal(
    buildMermaidExportFilename("flowchart TD\n  A-->B", "AntiCode Chart"),
    "anticode-chart-flowchart.png",
  );
  assert.equal(buildMermaidExportFilename("   "), "mermaid-diagram.png");
});
