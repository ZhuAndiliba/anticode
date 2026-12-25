import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_HOST_PALETTE,
  buildMonacoThemeData,
  buildXTermTheme,
  compositeRgbaOverRgb,
  contrastRatio,
  detectDocumentThemePolarity,
  observeRootThemeChanges,
  parseCssColor,
  readHostThemeTokens,
  resolveHostPalette,
  resolveOpaqueHex,
  serializeThemeKey,
  withHexAlpha,
} from "./editorThemeSync.ts";

const HEX6_RE = /^#[0-9a-f]{6}$/;
const HEX6_OR_8_RE = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;
const MONACO_RULE_HEX_RE = /^[0-9a-f]{6}$/;

test("parseCssColor parses hex, rgb, rgba, modern slash syntax, percentages, and rejects invalid inputs", () => {
  assert.deepEqual(parseCssColor("#abc"), [0xaa, 0xbb, 0xcc, 1]);
  assert.deepEqual(parseCssColor("#0f8f"), [0x00, 0xff, 0x88, 1]);
  assert.deepEqual(parseCssColor("#102030"), [0x10, 0x20, 0x30, 1]);
  assert.deepEqual(parseCssColor("#10203080"), [0x10, 0x20, 0x30, 128 / 255]);
  assert.deepEqual(parseCssColor("rgb(16, 32, 48)"), [16, 32, 48, 1]);
  assert.deepEqual(parseCssColor("rgba(16, 32, 48, 0.5)"), [16, 32, 48, 0.5]);
  assert.deepEqual(parseCssColor("rgb(16 32 48 / 50%)"), [16, 32, 48, 0.5]);
  assert.deepEqual(parseCssColor("rgb(100%, 50%, 0%)"), [255, 128, 0, 1]);
  assert.deepEqual(parseCssColor("transparent"), [0, 0, 0, 0]);

  // Invalid inputs must return null safely
  assert.equal(parseCssColor(""), null);
  assert.equal(parseCssColor("   "), null);
  assert.equal(parseCssColor(null), null);
  assert.equal(parseCssColor(undefined), null);
  assert.equal(parseCssColor("#12345"), null);
  assert.equal(parseCssColor("#zzzzzz"), null);
  assert.equal(parseCssColor("rgb(10, 20)"), null);
  assert.equal(parseCssColor("rgb(10, 20, 30 / 0.5)"), null);
  assert.equal(parseCssColor("color-mix(in srgb, red 50%, blue)"), null);
  assert.equal(parseCssColor("var(--bg-canvas)"), null);
});

test("resolveOpaqueHex composites semi-transparent colors over dark/light base and falls back safely", () => {
  // Semi-transparent white over dark backdrop (#121215 = 18,18,21)
  const darkOverlay = resolveOpaqueHex("rgba(255, 255, 255, 0.5)", {
    isDark: true,
    fallback: "#121215",
  });
  assert.equal(darkOverlay, "#89898a");

  // Semi-transparent black over light backdrop (#ffffff)
  const lightOverlay = resolveOpaqueHex("rgba(0, 0, 0, 0.2)", {
    isDark: false,
    fallback: "#ffffff",
  });
  assert.equal(lightOverlay, "#cccccc");

  // 0-alpha / transparent resolves directly to the backdrop
  assert.equal(
    resolveOpaqueHex("transparent", { isDark: true, fallback: "#1e1e23", backdrop: "#101010" }),
    "#101010",
  );
  assert.equal(
    resolveOpaqueHex("rgba(10, 20, 30, 0)", { isDark: false, fallback: "#f4f4f5" }),
    "#ffffff",
  );

  // Invalid CSS value falls back cleanly to normalized opaque hex
  assert.equal(
    resolveOpaqueHex("not-a-color", { isDark: true, fallback: "#ABC" }),
    "#aabbcc",
  );
  assert.equal(
    resolveOpaqueHex("color-mix(in srgb, red 20%, blue)", { isDark: false, fallback: "#f4f4f5" }),
    "#f4f4f5",
  );
  // Even an invalid fallback safely recovers to mode default
  assert.equal(
    resolveOpaqueHex("bad", { isDark: true, fallback: "also-bad" }),
    "#121215",
  );

  assert.deepEqual(compositeRgbaOverRgb([200, 100, 50, 0.25], [20, 20, 20]), [65, 40, 28]);
  assert.equal(withHexAlpha("#4560f5", 0.5), "#4560f580");
});

test("buildMonacoThemeData emits valid Monaco colors and adapts to theme plugin dark/light presets", () => {
  // Stock dark & light defaults
  const stockDark = buildMonacoThemeData("dark");
  const stockLight = buildMonacoThemeData("light");
  assert.equal(stockDark.base, "vs-dark");
  assert.equal(stockLight.base, "vs");
  assert.equal(stockDark.colors["editor.background"], DEFAULT_HOST_PALETTE.dark.bgCanvas);
  assert.equal(stockLight.colors["editor.background"], DEFAULT_HOST_PALETTE.light.bgCanvas);

  // Vesper (黑金) dark preset with semi-transparent wallpaper surfaces
  const vesperDark = buildMonacoThemeData("dark", {
    bgCanvas: "rgba(16, 16, 16, 0.88)",
    bgSurface: "rgba(24, 24, 24, 0.92)",
    bgSubtle: "rgba(20, 19, 18, 0.86)",
    borderDefault: "#282624",
    textPrimary: "#F5F5F4",
    textMuted: "#8C877E",
    accent: "#EEB678",
  });
  assert.equal(vesperDark.base, "vs-dark");
  assert.match(vesperDark.colors["editor.background"], HEX6_RE);
  assert.equal(vesperDark.colors["editorCursor.foreground"], "#eeb678");
  assert.equal(vesperDark.colors["editor.foreground"], "#f5f5f4");
  assert.notEqual(vesperDark.colors["editor.background"], "#0e1117");
  assert.ok(
    contrastRatio(vesperDark.colors["editor.foreground"], vesperDark.colors["editor.background"]) >= 7,
    "vesper dark foreground contrast must stay high",
  );

  // Everforest (苍松) light preset with warm rice-paper tones
  const everforestLight = buildMonacoThemeData("light", {
    bgCanvas: "rgba(245, 241, 230, 0.9)",
    bgSurface: "rgba(252, 249, 242, 0.96)",
    bgSubtle: "rgba(237, 231, 215, 0.9)",
    borderDefault: "#D8D1C0",
    textPrimary: "#434D52",
    textMuted: "#707B75",
    accent: "#5A8233",
  });
  assert.equal(everforestLight.base, "vs");
  assert.equal(everforestLight.colors["editorCursor.foreground"], "#5a8233");
  assert.notEqual(everforestLight.colors["editor.background"], stockLight.colors["editor.background"]);
  assert.ok(
    contrastRatio(everforestLight.colors["editor.foreground"], everforestLight.colors["editor.background"]) >= 7,
    "everforest light foreground contrast must stay high",
  );

  // Validate every Monaco color & rule token format across all presets
  for (const theme of [stockDark, stockLight, vesperDark, everforestLight]) {
    for (const [key, val] of Object.entries(theme.colors)) {
      assert.match(val, HEX6_OR_8_RE, `Monaco color ${key} must be valid hex: ${val}`);
    }
    for (const rule of theme.rules) {
      assert.match(rule.foreground, MONACO_RULE_HEX_RE, `Monaco rule ${rule.token} must be 6-hex without #`);
    }
  }
});

test("buildXTermTheme outputs 100% opaque #RRGGBB colors and tracks preset color temperature", () => {
  // Everforest dark with semi-transparent wallpaper surface
  const everforestDark = buildXTermTheme("dark", {
    bgCode: "rgba(29, 34, 38, 0.72)",
    textPrimary: "#D3C6AA",
    textMuted: "#859289",
    accent: "#A7C080",
    success: "#3dd68c",
    warn: "#f0b24a",
    danger: "#f26d63",
  });

  // Kanagawa light preset
  const kanagawaLight = buildXTermTheme("light", {
    bgCode: "rgba(237, 231, 216, 0.9)",
    textPrimary: "#22262D",
    textMuted: "#6A665A",
    accent: "#2D4F67",
    success: "#1f9d63",
    warn: "#c77d17",
    danger: "#d6453a",
  });

  // Invalid tokens safely fall back to stock dark palette
  const invalidFallback = buildXTermTheme("dark", {
    bgCode: "invalid-bg",
    textPrimary: "",
    textMuted: "rgb(broken)",
    accent: null,
  });

  assert.equal(everforestDark.cursor, "#a7c080");
  assert.equal(everforestDark.foreground, "#d3c6aa");
  assert.equal(everforestDark.cursorAccent, everforestDark.background);
  assert.notEqual(everforestDark.background, "#0f131b");

  assert.equal(kanagawaLight.cursor, "#2d4f67");
  assert.equal(kanagawaLight.foreground, "#22262d");
  assert.ok(contrastRatio(kanagawaLight.foreground, kanagawaLight.background) >= 7);
  assert.ok(contrastRatio(kanagawaLight.brightWhite, kanagawaLight.background) >= 7);

  assert.equal(invalidFallback.background, DEFAULT_HOST_PALETTE.dark.bgCode);
  assert.equal(invalidFallback.foreground, DEFAULT_HOST_PALETTE.dark.textPrimary);
  assert.equal(invalidFallback.cursor, DEFAULT_HOST_PALETTE.dark.accent);

  for (const theme of [everforestDark, kanagawaLight, invalidFallback]) {
    for (const [key, val] of Object.entries(theme)) {
      assert.match(val, HEX6_RE, `xterm theme.${key} must be opaque #rrggbb, got ${val}`);
    }
  }
});

test("resolveHostPalette falls back bgCode to bgCanvas when --bg-code is omitted", () => {
  const palette = resolveHostPalette("dark", {
    bgCanvas: "#1f1f28",
  });
  assert.equal(palette.bgCanvas, "#1f1f28");
  assert.equal(palette.bgCode, "#1f1f28");
});

test("readHostThemeTokens and detectDocumentThemePolarity read computed style and data-theme cleanly", () => {
  const mockValues = new Map([
    ["--bg-canvas", "  #1f1f28 "],
    ["--bg-code", "rgba(20, 20, 27, 0.9)"],
    ["--accent", "#7E9CD8"],
    ["--text-primary", "#DCD7BA"],
  ]);
  const tokens = readHostThemeTokens({
    getPropertyValue(name) {
      return mockValues.get(name) ?? "";
    },
  });
  assert.equal(tokens.bgCanvas, "#1f1f28");
  assert.equal(tokens.bgCode, "rgba(20, 20, 27, 0.9)");
  assert.equal(tokens.accent, "#7E9CD8");
  assert.equal(tokens.textPrimary, "#DCD7BA");
  assert.equal(tokens.warn, "");

  assert.equal(detectDocumentThemePolarity("light", { getAttribute: () => "dark" }), "dark");
  assert.equal(detectDocumentThemePolarity("dark", { getAttribute: () => "light" }), "light");
  assert.equal(detectDocumentThemePolarity("dark", { getAttribute: () => null }), "dark");

  const a = buildXTermTheme("dark", tokens);
  const b = buildXTermTheme("dark", tokens);
  assert.equal(serializeThemeKey(a), serializeThemeKey(b));
});

test("observeRootThemeChanges coalesces multiple attribute mutations per frame and disconnects cleanly", () => {
  let observedTarget = null;
  let observedOptions = null;
  let observerCallback = null;
  let disconnectedCount = 0;

  class MockMutationObserver {
    constructor(cb) {
      observerCallback = cb;
    }
    observe(target, opts) {
      observedTarget = target;
      observedOptions = opts;
    }
    disconnect() {
      disconnectedCount += 1;
    }
  }

  let nextFrameId = 1;
  const queuedFrames = new Map();
  let cancelledFrames = 0;
  let calls = 0;

  const fakeRoot = {};
  const stop = observeRootThemeChanges(
    () => {
      calls += 1;
    },
    {
      root: fakeRoot,
      MutationObserverCtor: MockMutationObserver,
      scheduleFrame(cb) {
        const id = nextFrameId++;
        queuedFrames.set(id, cb);
        return id;
      },
      cancelFrame(id) {
        if (queuedFrames.delete(id)) cancelledFrames += 1;
      },
    },
  );

  assert.equal(observedTarget, fakeRoot);
  assert.deepEqual(observedOptions, {
    attributes: true,
    attributeFilter: ["data-theme", "style"],
  });

  // Multiple bursts in the same frame coalesce to one callback
  observerCallback([], {});
  observerCallback([], {});
  observerCallback([], {});
  assert.equal(queuedFrames.size, 1);
  assert.equal(calls, 0);

  for (const [id, cb] of Array.from(queuedFrames.entries())) {
    queuedFrames.delete(id);
    cb();
  }
  assert.equal(calls, 1);

  // Queue another mutation then disconnect before frame fires: pending frame must be cancelled
  observerCallback([], {});
  assert.equal(queuedFrames.size, 1);
  stop();
  stop(); // idempotent
  assert.equal(cancelledFrames, 1);
  assert.equal(disconnectedCount, 1);
  assert.equal(queuedFrames.size, 0);
  assert.equal(calls, 1);
});
