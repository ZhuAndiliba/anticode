import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import opticsPlugin from "../dist/index.mjs";
import {
  DEFAULT_SETTINGS,
  THEME_PRESETS,
  VALID_WALLPAPERS,
  buildThemeTokens,
  normalizeSettings,
} from "../dist/presets.mjs";
import * as wallpaperMod from "../dist/wallpaper.mjs";
import {
  CUSTOM_WALLPAPER_KEY,
  WALLPAPER_STYLE_ID,
  computeWallpaperScrim,
  extractPaletteFromRgba,
  renderWallpaper,
} from "../dist/wallpaper.mjs";
import { PANEL_STYLE_ID, ensurePanelStyles } from "../dist/settings-panel.mjs";
import { packPlugin } from "../scripts/pack.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pluginRoot, "..", "..");

const REMOVED_DEAD_TOKENS = ["--composer-beam", "--surface-alpha", "--code-ligatures"];
const LEGACY_BUILTIN_WALLPAPERS = [
  "aurora-mesh",
  "orbital-rings",
  "topographic-grid",
  "warm-grain",
];

class MiniElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.className = "";
    this.type = "";
    this.id = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.src = "";
    this.min = "";
    this.max = "";
    this.step = "";
    this.accept = "";
    this.files = [];
    this._textContent = "";
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join("");
  }

  set textContent(val) {
    this._textContent = String(val ?? "");
    this.children = [];
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type, extra = {}) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ target: this, currentTarget: this, ...extra });
    }
  }

  click() {
    this.dispatch("click");
  }

  queryAll(predicate, out = []) {
    if (predicate(this)) out.push(this);
    for (const child of this.children) {
      child.queryAll(predicate, out);
    }
    return out;
  }
}

function createMiniDocument() {
  const doc = {
    head: null,
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    getElementById(id) {
      return doc.head.children.find((el) => el.id === id) ?? null;
    },
  };
  doc.head = new MiniElement("head", doc);
  return doc;
}

function createMockContext({
  initialSettings = {},
  resolvedTheme = "dark",
  motionLevel = "full",
  initialKv = {},
} = {}) {
  let settings = { ...initialSettings };
  let mode = { resolved: resolvedTheme, motionLevel };
  let activeTokens = null;
  let tokenApplyCount = 0;
  let tokenDisposeCount = 0;

  const settingsListeners = new Set();
  const themeListeners = new Set();
  const slots = new Map();
  const notices = [];
  const kv = new Map(Object.entries(initialKv));
  const cleanups = [];

  const ctx = Object.freeze({
    apiVersion: 4,
    pluginId: "com.antigravity.optics",
    hostVersion: "0.3.0",
    assetUrl: (relPath) => `agplugin://localhost/com.antigravity.optics/${relPath}`,
    ui: Object.freeze({
      registerSlot(slotId, renderer) {
        slots.set(slotId, renderer);
        return { dispose: () => slots.delete(slotId) };
      },
      registerView() {
        return { dispose() {} };
      },
      openView() {},
      showNotice(msg, level = "info") {
        notices.push({ msg, level });
      },
    }),
    settings: Object.freeze({
      getAll: async () => ({ ...settings }),
      set: async (patch) => {
        settings = { ...settings, ...patch };
        for (const cb of settingsListeners) cb({ ...settings });
        return { ...settings };
      },
      onChange: (cb) => {
        settingsListeners.add(cb);
        return { dispose: () => settingsListeners.delete(cb) };
      },
    }),
    theme: Object.freeze({
      getMode: () => ({ ...mode }),
      applyTokens: (tokens) => {
        tokenApplyCount += 1;
        activeTokens = { ...tokens };
        let disposed = false;
        return {
          dispose() {
            if (disposed) return;
            disposed = true;
            tokenDisposeCount += 1;
            activeTokens = null;
          },
        };
      },
      setMotionLevel: (next) => {
        mode = { ...mode, motionLevel: next };
        for (const cb of themeListeners) cb({ ...mode });
      },
      onChange: (cb) => {
        themeListeners.add(cb);
        return { dispose: () => themeListeners.delete(cb) };
      },
    }),
    bridge: Object.freeze({
      async call(capability, params = {}) {
        if (capability === "storage.plugin") {
          if (params.op === "get") {
            const exists = kv.has(params.key);
            return { key: params.key, value: exists ? kv.get(params.key) : null, exists };
          }
          if (params.op === "set") {
            kv.set(params.key, params.value);
            return { ok: true, key: params.key };
          }
          if (params.op === "delete") {
            const deleted = kv.delete(params.key);
            return { ok: true, key: params.key, deleted };
          }
          if (params.op === "list") {
            return { keys: [...kv.keys()] };
          }
        }
        throw new Error(`Unsupported capability: ${capability}`);
      },
    }),
    onCleanup(fn) {
      cleanups.push(fn);
    },
  });

  return {
    ctx,
    slots,
    notices,
    kv,
    cleanups,
    getSettings: () => ({ ...settings }),
    getMode: () => ({ ...mode }),
    getActiveTokens: () => (activeTokens ? { ...activeTokens } : null),
    getTokenCounts: () => ({ tokenApplyCount, tokenDisposeCount }),
    emitHostThemeChange(nextMode) {
      mode = { ...mode, ...nextMode };
      for (const cb of themeListeners) cb({ ...mode });
    },
    getListenerCounts: () => ({
      settingsListeners: settingsListeners.size,
      themeListeners: themeListeners.size,
    }),
  };
}

function readZipEntryNames(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "Valid ZIP EOCD record must exist");
  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50);
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const rawPayload = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(rawPayload) : rawPayload;

    entries.push({ name, data });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test("optics plugin.json v0.3.0 matches Plugin API 4 schema without legacy wallpapers or codeLigatures", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"),
  );
  assert.equal(manifest.apiVersion, 4);
  assert.equal(manifest.id, "com.antigravity.optics");
  assert.equal(manifest.name, "主题与壁纸");
  assert.equal(manifest.version, "0.3.0");
  assert.equal(manifest.category, "appearance");
  assert.equal(manifest.entry.frontend, "dist/index.mjs");
  assert.deepEqual(manifest.permissions, ["theme.tokens", "storage.plugin"]);
  assert.deepEqual(manifest.contributes.slots, ["wallpaper", "settings.panel"]);

  const props = manifest.contributes.settingsSchema.properties;
  assert.deepEqual(props.preset.enum, [
    "default",
    "aurora",
    "vesper",
    "kanagawa",
    "everforest",
    "custom",
  ]);
  assert.deepEqual(props.wallpaper.enum, ["none", "custom"]);
  assert.deepEqual([...VALID_WALLPAPERS], ["none", "custom"]);
  assert.equal("codeLigatures" in props, false, "codeLigatures must be removed from settingsSchema");
  assert.equal("codeLigatures" in DEFAULT_SETTINGS, false, "codeLigatures must be removed from DEFAULT_SETTINGS");

  // Bidirectional parity between DEFAULT_SETTINGS and settingsSchema.properties
  assert.deepEqual(Object.keys(props).sort(), Object.keys(DEFAULT_SETTINGS).sort());
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.entry.frontend)));
});

test("normalizeSettings migrates legacy presets & built-in wallpapers safely and ignores codeLigatures", () => {
  // Legacy preset IDs migrate seamlessly
  assert.equal(normalizeSettings({ preset: "native" }).preset, "default");
  assert.equal(normalizeSettings({ preset: "aurora-glass" }).preset, "aurora");
  assert.equal(normalizeSettings({ preset: "warm-atelier" }).preset, "vesper");
  assert.equal(normalizeSettings({ preset: "midnight-ocean" }).preset, "kanagawa");
  assert.equal(normalizeSettings({ preset: "cyber-minimal" }).preset, "everforest");

  // Legacy built-in vector wallpaper values fall back safely to "none" without throwing
  for (const legacyWp of LEGACY_BUILTIN_WALLPAPERS) {
    const normalized = normalizeSettings({ wallpaper: legacyWp, codeLigatures: false });
    assert.equal(normalized.wallpaper, "none", `Legacy wallpaper ${legacyWp} must fall back to "none"`);
    assert.equal("codeLigatures" in normalized, false, "Legacy codeLigatures must be silently ignored");
  }

  // Valid custom wallpaper is preserved
  assert.equal(normalizeSettings({ wallpaper: "custom" }).wallpaper, "custom");

  // Built-in vector wallpaper exports & renderers are completely removed
  assert.equal("BUILTIN_WALLPAPERS" in wallpaperMod, false);
  assert.equal("buildOrbitalSvgUri" in wallpaperMod, false);
  assert.equal("buildTopographicSvgUri" in wallpaperMod, false);
  assert.equal("buildWarmGrainSvgUri" in wallpaperMod, false);

  const doc = createMiniDocument();
  const wpContainer = doc.createElement("div");
  for (const legacyWp of LEGACY_BUILTIN_WALLPAPERS) {
    renderWallpaper(wpContainer, {
      settings: { ...DEFAULT_SETTINGS, wallpaper: legacyWp },
      resolvedTheme: "dark",
      motionLevel: "full",
      customWallpaper: null,
    });
    assert.equal(wpContainer.children.length, 0, `Legacy wallpaper ${legacyWp} must render nothing`);
  }
});

test("emitted tokens match src/styles/tokens.css and omit dead tokens (--composer-beam, --surface-alpha, --code-ligatures)", () => {
  const tokensCssPath = path.join(repoRoot, "src", "styles", "tokens.css");
  const cssText = fs.readFileSync(tokensCssPath, "utf8");
  const definedVars = new Set(cssText.match(/--[a-z0-9-]+(?=\s*:)/gi) || []);

  // Pure default (even with legacy removed fields) returns null (zero inline overrides)
  assert.equal(buildThemeTokens(DEFAULT_SETTINGS, "dark"), null);
  assert.equal(buildThemeTokens(DEFAULT_SETTINGS, "light"), null);
  assert.equal(
    buildThemeTokens({ ...DEFAULT_SETTINGS, wallpaper: "aurora-mesh", codeLigatures: false }, "dark"),
    null,
  );

  const fakeCustomWp = {
    dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    tone: "dark",
    swatches: [
      {
        label: "月光冰银",
        primary: "#96BCD8",
        lightPrimary: "#1D4ED8",
        aura2: "#E6B580",
        lightAura2: "#D97706",
      },
    ],
  };

  for (const preset of THEME_PRESETS) {
    for (const mode of ["dark", "light"]) {
      const tokens = buildThemeTokens(
        {
          ...DEFAULT_SETTINGS,
          preset: preset.id,
          wallpaper: preset.id === "custom" ? "custom" : "none",
          surfaceOpacity: preset.id === "default" ? 85 : preset.recommended.surfaceOpacity,
          backdropBlur: preset.id === "default" ? 12 : preset.recommended.backdropBlur,
          accentTone: preset.id === "vesper" ? "iris" : "follow",
          cornerStyle:
            preset.id === "kanagawa"
              ? "soft"
              : preset.id === "everforest"
                ? "sharp"
                : "balanced",
          userBubbleTint: preset.id === "aurora",
          userBubblePreset: "ocean",
        },
        mode,
        fakeCustomWp,
      );
      assert.ok(tokens, `Expected tokens for ${preset.id} (${mode})`);
      for (const dead of REMOVED_DEAD_TOKENS) {
        assert.equal(
          dead in tokens,
          false,
          `Dead/removed token ${dead} must not be emitted for ${preset.id} (${mode})`,
        );
      }
      assert.ok("--backdrop-blur" in tokens, `Expected --backdrop-blur for ${preset.id} (${mode})`);
      for (const key of Object.keys(tokens)) {
        assert.ok(
          definedVars.has(key),
          `Token ${key} from preset ${preset.id} (${mode}) is not defined in src/styles/tokens.css`,
        );
      }
    }
  }
});

test("all dark theme presets maintain strictly monotonic surface elevation (canvas < subtle < surface < elevated)", () => {
  const luminance = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  for (const preset of THEME_PRESETS) {
    const surfaces = preset.palettes?.dark?.surfaces;
    assert.ok(surfaces, `Dark surfaces missing for preset ${preset.id}`);
    const c = luminance(surfaces.canvas);
    const sb = luminance(surfaces.subtle);
    const sf = luminance(surfaces.surface);
    const el = luminance(surfaces.elevated);
    assert.ok(
      c < sb && sb < sf && sf < el,
      `Preset ${preset.id} dark surfaces must be strictly increasing: canvas=${c.toFixed(1)}, subtle=${sb.toFixed(1)}, surface=${sf.toFixed(1)}, elevated=${el.toFixed(1)}`,
    );
  }
});

test("extractPaletteFromRgba extracts 3 distinct dual-mode swatches and detects tone", () => {
  const pixels = new Uint8Array(48 * 48 * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 45;
    pixels[i + 1] = 212;
    pixels[i + 2] = 191;
    pixels[i + 3] = 255;
  }
  const res = extractPaletteFromRgba(pixels);
  assert.equal(res.tone, "light");
  assert.equal(res.swatches.length, 3);
  for (const sw of res.swatches) {
    assert.match(sw.primary, /^#[0-9A-F]{6}$/);
    assert.match(sw.lightPrimary, /^#[0-9A-F]{6}$/);
    assert.match(sw.aura2, /^#[0-9A-F]{6}$/);
    assert.ok(sw.label.length > 0);
  }
});

test("computeWallpaperScrim responds inversely to wallpaperOpacity and adapts to dark/light & cross-tone images", () => {
  const darkHigh = computeWallpaperScrim(95, "dark", "dark");
  const darkMid = computeWallpaperScrim(78, "dark", "dark");
  const darkLow = computeWallpaperScrim(30, "dark", "dark");
  assert.ok(Number(darkHigh.scrimAlpha) < Number(darkMid.scrimAlpha));
  assert.ok(Number(darkMid.scrimAlpha) < Number(darkLow.scrimAlpha));
  assert.match(darkMid.background, /rgba\(8,\s*12,\s*18,/);

  const lightMid = computeWallpaperScrim(78, "light", "light");
  assert.match(lightMid.background, /rgba\(248,\s*246,\s*242,/);
  assert.equal(lightMid.baseCanvas, "#EAE6DF");
  assert.equal(darkMid.baseCanvas, "#080C12");

  // Cross-tone protection: bright image in dark mode & dark image in light mode strengthen scrim
  const darkWithBrightPhoto = computeWallpaperScrim(78, "dark", "light");
  const lightWithDarkPhoto = computeWallpaperScrim(78, "light", "dark");
  assert.ok(Number(darkWithBrightPhoto.scrimAlpha) > Number(darkMid.scrimAlpha));
  assert.ok(Number(lightWithDarkPhoto.scrimAlpha) > Number(lightMid.scrimAlpha));
});

test("panel CSS follows ui-standards (no fractional px font sizes, no raw px font-size or non-standard radii)", () => {
  const doc = createMiniDocument();
  const styleEl = ensurePanelStyles(doc);
  assert.ok(styleEl);
  const css = styleEl.textContent;

  // No fractional px font-size (e.g. 9.5px, 10.5px, 11.5px, 12.5px) or raw px font-size
  for (const match of css.matchAll(/font-size\s*:\s*([^;{}]+)/g)) {
    const val = match[1].trim();
    assert.match(
      val,
      /^var\(--text-/,
      `Panel font-size must use host --text-* token, got: ${val}`,
    );
  }

  // Every border-radius must use var(--radius-*), 0, or 50%
  for (const match of css.matchAll(/border-radius\s*:\s*([^;{}]+)/g)) {
    const val = match[1].trim();
    const cleaned = val.replace(/var\(\s*--radius-[a-z0-9-]+(?:\s*,[^)]+)?\)/g, "").trim();
    const leftovers = cleaned.split(/\s+/).filter(Boolean);
    for (const token of leftovers) {
      assert.ok(
        token === "0" || token === "50%",
        `Panel border-radius must use var(--radius-*), 0, or 50%, got: ${val}`,
      );
    }
  }

  // .optics-mode-pill must use high-contrast surface/text semantic tokens (never --text-on-accent on dark rgba)
  const modePillRule = css.match(/\.optics-mode-pill\s*\{([^}]*)\}/)?.[1] || "";
  assert.ok(modePillRule.length > 0, "Expected .optics-mode-pill CSS rule");
  assert.match(modePillRule, /var\(--bg-elevated\)/);
  assert.match(modePillRule, /var\(--border-default\)/);
  assert.match(modePillRule, /var\(--text-primary\)/);
  assert.equal(modePillRule.includes("--text-on-accent"), false);
  assert.equal(/rgba\(\s*8\s*,\s*12\s*,\s*18/.test(modePillRule), false);
});

test("optics panel hides wallpaper controls until custom/upload, collapses advanced glass, and has no built-in wallpapers or codeLigatures", async () => {
  const env = createMockContext({ resolvedTheme: "dark", motionLevel: "full" });
  const doc = createMiniDocument();
  const wpContainer = doc.createElement("div");
  const panelContainer = doc.createElement("div");

  await opticsPlugin.activate(env.ctx);
  assert.ok(env.slots.has("wallpaper"));
  assert.ok(env.slots.has("settings.panel"));
  assert.equal(env.getActiveTokens(), null, "Stock default leaves tokens clean");

  const wpTeardown = env.slots.get("wallpaper").mount(wpContainer, {
    pluginId: env.ctx.pluginId,
    onCleanup: () => {},
  });
  const panelTeardown = env.slots.get("settings.panel").mount(panelContainer, {
    pluginId: env.ctx.pluginId,
    onCleanup: () => {},
  });

  // 6 unified theme gallery cards, 0 built-in vector wallpaper cards, 0 codeLigatures toggles
  const themeCards = panelContainer.queryAll((el) => el.getAttribute("data-preset-id") !== null);
  assert.equal(themeCards.length, 6);
  assert.equal(
    panelContainer.queryAll((el) => el.getAttribute("data-wallpaper-id") !== null).length,
    0,
  );
  assert.equal(
    panelContainer.queryAll((el) => el.getAttribute("data-toggle") === "codeLigatures").length,
    0,
  );

  // Wallpaper studio collapsed by default (no image, preset=default)
  const studio = panelContainer.queryAll(
    (el) => el.getAttribute("data-section") === "wallpaper-studio",
  )[0];
  const studioControls = panelContainer.queryAll(
    (el) => el.getAttribute("data-section") === "wallpaper-controls",
  )[0];
  const clearBtn = panelContainer.queryAll(
    (el) => el.getAttribute("data-action") === "clear-wallpaper",
  )[0];
  assert.ok(studio && studioControls && clearBtn);
  assert.equal(studio.getAttribute("data-expanded"), "false");
  assert.equal(studioControls.style.display, "none");
  assert.equal(clearBtn.style.display, "none");

  // Advanced glass micro-tuning is inside a default-collapsed <details>
  const advancedDetails = panelContainer.queryAll(
    (el) => el.tagName === "DETAILS" && el.getAttribute("data-section") === "advanced-glass",
  )[0];
  assert.ok(advancedDetails, "Expected collapsible <details> for advanced glass tuning");
  assert.equal(advancedDetails.getAttribute("open"), null, "<details> must be collapsed by default");
  const advSliders = advancedDetails
    .queryAll((el) => el.getAttribute("data-slider") !== null)
    .map((el) => el.getAttribute("data-slider"));
  assert.deepEqual(advSliders, ["surfaceOpacity", "backdropBlur"]);

  // Switch to aurora via visual gallery card click -> recommended surfaceOpacity & backdropBlur apply
  const auroraBtn = panelContainer.queryAll(
    (el) => el.getAttribute("data-preset-id") === "aurora",
  )[0];
  auroraBtn.click();
  await new Promise((r) => setTimeout(r, 10));

  const darkTokens = env.getActiveTokens();
  assert.ok(darkTokens);
  assert.equal(darkTokens["--accent"], "#2DD4BF");
  assert.equal(darkTokens["--backdrop-blur"], "14px");
  for (const dead of REMOVED_DEAD_TOKENS) {
    assert.equal(dead in darkTokens, false);
  }
  const advSummary = panelContainer.queryAll(
    (el) => el.getAttribute("data-role") === "advanced-glass-summary",
  )[0];
  assert.equal(advSummary.textContent, "表面 88% · 模糊 14 px");

  // Studio remains collapsed when switching between non-custom presets without an uploaded image
  assert.equal(studio.getAttribute("data-expanded"), "false");
  assert.equal(studioControls.style.display, "none");

  // Selecting custom preset (even before uploading an image) expands studio controls
  await env.ctx.settings.set({ preset: "custom" });
  assert.equal(studio.getAttribute("data-expanded"), "true");
  assert.equal(studioControls.style.display, "");
  await env.ctx.settings.set({ preset: "aurora" });
  assert.equal(studio.getAttribute("data-expanded"), "false");
  assert.equal(studioControls.style.display, "none");

  // Switch host resolved theme to light -> tokens auto-update
  env.emitHostThemeChange({ resolved: "light" });
  const lightTokens = env.getActiveTokens();
  assert.ok(lightTokens);
  assert.equal(lightTokens["--accent"], "#0D9488");

  // Override accent tone, corner style, user bubble tint, and reduced motion
  await env.ctx.settings.set({
    accentTone: "iris",
    cornerStyle: "soft",
    userBubbleTint: true,
    userBubblePreset: "plum",
    motionLevel: "reduced",
  });
  const refined = env.getActiveTokens();
  assert.equal(refined["--accent"], "#7C3AED");
  assert.equal(refined["--radius-lg"], "15px");
  assert.match(refined["--user-bubble-bg"], /^rgba\(/);
  assert.equal(env.getMode().motionLevel, "reduced");

  // Reset defaults restores stock null tokens
  const resetBtn = panelContainer.queryAll(
    (el) => el.getAttribute("data-action") === "reset-defaults",
  )[0];
  resetBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.getActiveTokens(), null);
  assert.equal(wpContainer.children.length, 0);

  wpTeardown();
  panelTeardown();
  opticsPlugin.deactivate();
});

test("optics uploads custom wallpaper, expands studio, renders adaptive scrim + contain backdrop, and clears cleanly", async () => {
  const env = createMockContext({ resolvedTheme: "dark" });
  const doc = createMiniDocument();
  const wpContainer = doc.createElement("div");
  const panelContainer = doc.createElement("div");

  await opticsPlugin.activate(env.ctx);
  env.slots.get("wallpaper").mount(wpContainer, {
    pluginId: env.ctx.pluginId,
    onCleanup: () => {},
  });
  env.slots.get("settings.panel").mount(panelContainer, {
    pluginId: env.ctx.pluginId,
    onCleanup: () => {},
  });

  const sampleDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  const studio = panelContainer.queryAll(
    (el) => el.getAttribute("data-section") === "wallpaper-studio",
  )[0];
  const studioControls = panelContainer.queryAll(
    (el) => el.getAttribute("data-section") === "wallpaper-controls",
  )[0];
  assert.equal(studio.getAttribute("data-expanded"), "false");
  assert.equal(studioControls.style.display, "none");

  const fileInput = panelContainer.queryAll(
    (el) => el.getAttribute("data-action") === "custom-wallpaper-input",
  )[0];
  fileInput.files = [
    {
      dataUrl: sampleDataUrl,
      name: "studio.png",
      tone: "light",
      portrait: false,
      swatches: [
        {
          label: "月光冰银",
          primary: "#96BCD8",
          lightPrimary: "#1D4ED8",
          aura2: "#E6B580",
          lightAura2: "#D97706",
        },
        {
          label: "散景流金",
          primary: "#E8B77D",
          lightPrimary: "#B45309",
          aura2: "#8EB4D0",
          lightAura2: "#0284C7",
        },
      ],
    },
  ];
  fileInput.dispatch("change");
  await new Promise((r) => setTimeout(r, 15));

  // Stored in storage.plugin KV, NOT inside settings.json
  const stored = env.kv.get(CUSTOM_WALLPAPER_KEY);
  assert.ok(stored);
  assert.equal(stored.dataUrl, sampleDataUrl);
  assert.equal(stored.name, "studio.png");
  assert.equal(env.getSettings().wallpaper, "custom");
  assert.equal(env.getSettings().preset, "custom");
  assert.equal("dataUrl" in env.getSettings(), false);
  assert.equal(env.getActiveTokens()["--accent"], "#96BCD8");

  // Studio expands on upload
  assert.equal(studio.getAttribute("data-expanded"), "true");
  assert.equal(studioControls.style.display, "");

  // Scrim layer rendered in dark mode and controlled inversely by wallpaperOpacity
  const getScrim = () =>
    wpContainer.queryAll((el) => el.className === "optics-wp-scrim")[0];
  const initialScrim = getScrim();
  assert.ok(initialScrim, "Expected adaptive scrim overlay on custom wallpaper");
  assert.equal(initialScrim.getAttribute("data-optics-scrim"), "dark");
  const alphaAt78 = Number(initialScrim.getAttribute("data-scrim-alpha"));

  await env.ctx.settings.set({ wallpaperOpacity: 35 });
  const alphaAt35 = Number(getScrim().getAttribute("data-scrim-alpha"));
  assert.ok(
    alphaAt35 > alphaAt78,
    `Lower wallpaperOpacity must increase scrim alpha (${alphaAt35} > ${alphaAt78})`,
  );

  // Host switches to light mode -> scrim flips to light radial gradient
  env.emitHostThemeChange({ resolved: "light" });
  const lightScrim = getScrim();
  assert.equal(lightScrim.getAttribute("data-optics-scrim"), "light");
  assert.match(lightScrim.style.background, /rgba\(248,\s*246,\s*242,/);

  // Switch swatch + contain fit mode -> blurred echo backdrop + main image + scrim (no black bars)
  await env.ctx.settings.set({ wallpaperSwatch: 1, wallpaperFit: "contain", wallpaperBlur: 6 });
  assert.equal(env.getActiveTokens()["--accent"], "#B45309");
  const imgs = wpContainer.queryAll((el) => el.tagName === "IMG");
  assert.equal(imgs.length, 2, "Expected blurred echo backdrop + main <img> in contain fit mode");
  assert.equal(imgs[0].className, "optics-wp-backdrop");
  assert.equal(imgs[0].style.filter, "blur(36px) saturate(1.16)");
  assert.equal(imgs[1].src, sampleDataUrl);
  assert.equal(imgs[1].style.objectFit, "contain");
  assert.equal(imgs[1].style.filter, "blur(6px) saturate(1.06)");
  assert.ok(getScrim(), "Scrim must stay on top in contain mode");
  const posYRow = panelContainer.queryAll(
    (el) => el.getAttribute("data-slider-row") === "wallpaperPosY",
  )[0];
  assert.equal(posYRow.style.display, "none", "Vertical align slider is hidden in contain mode");

  // Switching back to cover mode re-shows vertical align slider and removes echo backdrop
  await env.ctx.settings.set({ wallpaperFit: "cover", wallpaperPosY: 30 });
  assert.equal(posYRow.style.display, "");
  const coverImgs = wpContainer.queryAll((el) => el.tagName === "IMG");
  assert.equal(coverImgs.length, 1);
  assert.equal(coverImgs[0].style.objectFit, "cover");
  assert.equal(coverImgs[0].style.objectPosition, "center 30%");

  // Switching to default card hides wallpaper cleanly while keeping uploaded photo available in studio
  const defaultCard = panelContainer.queryAll(
    (el) => el.getAttribute("data-preset-id") === "default",
  )[0];
  defaultCard.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.getSettings().wallpaper, "none");
  assert.equal(wpContainer.children.length, 0);
  assert.equal(studio.getAttribute("data-expanded"), "true");

  // Reject invalid format via file input (surfaces inline error message)
  fileInput.files = [{ dataUrl: "not-a-data-url", name: "bad.txt" }];
  fileInput.dispatch("change");
  await new Promise((r) => setTimeout(r, 15));
  const statusMsg = panelContainer.queryAll(
    (el) => el.className === "optics-status-msg",
  )[0];
  assert.equal(statusMsg.getAttribute("data-level"), "error");
  assert.match(statusMsg.textContent, /无效的图片 DataURL 格式/);

  // Clear custom wallpaper deletes KV, clears DOM, and collapses studio back down
  const clearBtn = panelContainer.queryAll(
    (el) => el.getAttribute("data-action") === "clear-wallpaper",
  )[0];
  clearBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(env.kv.has(CUSTOM_WALLPAPER_KEY), false);
  assert.equal(env.getSettings().wallpaper, "none");
  assert.equal(wpContainer.children.length, 0);
  assert.equal(studio.getAttribute("data-expanded"), "false");
  assert.equal(studioControls.style.display, "none");

  opticsPlugin.deactivate();
});

test("optics deactivate() cleans up tokens, DOM, styles, and listeners cleanly across two enable/disable cycles", async () => {
  const sampleDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  const env = createMockContext({
    initialSettings: {
      preset: "cyber-minimal",
      wallpaper: "aurora-mesh",
      wallpaperOpacity: 70,
      backdropBlur: 10,
      surfaceOpacity: 85,
      codeLigatures: false,
      motionLevel: "full",
    },
    initialKv: {
      [CUSTOM_WALLPAPER_KEY]: {
        dataUrl: sampleDataUrl,
        name: "cycle.png",
        tone: "dark",
        portrait: false,
        swatches: [
          {
            label: "冷翠青岚",
            primary: "#2DD4BF",
            lightPrimary: "#0D9488",
            aura2: "#818CF8",
            lightAura2: "#6366F1",
          },
        ],
      },
    },
  });
  const doc = createMiniDocument();
  const wpContainer = doc.createElement("div");
  const panelContainer = doc.createElement("div");

  // Cycle 1: legacy preset migrates to everforest, legacy aurora-mesh migrates to none, then switch to custom
  await opticsPlugin.activate(env.ctx);
  env.slots.get("wallpaper").mount(wpContainer, {
    pluginId: env.ctx.pluginId,
    onCleanup: () => {},
  });
  env.slots.get("settings.panel").mount(panelContainer, {
    pluginId: env.ctx.pluginId,
    onCleanup: () => {},
  });

  assert.ok(env.getActiveTokens());
  assert.equal(wpContainer.children.length, 0, "Legacy aurora-mesh migrated to none renders nothing");
  assert.equal(panelContainer.children.length, 1);
  assert.ok(doc.getElementById(WALLPAPER_STYLE_ID));
  assert.ok(doc.getElementById(PANEL_STYLE_ID));

  await env.ctx.settings.set({ preset: "custom", wallpaper: "custom" });
  assert.equal(wpContainer.children.length, 1);

  opticsPlugin.deactivate();

  assert.equal(env.getActiveTokens(), null, "Cycle 1: Tokens must be disposed on deactivate");
  assert.equal(wpContainer.children.length, 0, "Cycle 1: Wallpaper DOM must be cleared");
  assert.equal(panelContainer.children.length, 0, "Cycle 1: Settings panel DOM must be cleared");
  assert.equal(doc.getElementById(WALLPAPER_STYLE_ID), null, "Cycle 1: Wallpaper styles must be removed");
  assert.equal(doc.getElementById(PANEL_STYLE_ID), null, "Cycle 1: Panel styles must be removed");
  assert.equal(env.slots.size, 0, "Cycle 1: All slots must be unregistered");
  assert.deepEqual(env.getListenerCounts(), {
    settingsListeners: 0,
    themeListeners: 0,
  });

  // Cycle 2: re-enable, re-mount both slots, verify active state & clean teardown with zero leaks
  await opticsPlugin.activate(env.ctx);
  assert.equal(env.slots.size, 2);
  assert.deepEqual(env.getListenerCounts(), {
    settingsListeners: 1,
    themeListeners: 1,
  });

  env.slots.get("wallpaper").mount(wpContainer, {
    pluginId: env.ctx.pluginId,
    onCleanup: () => {},
  });
  env.slots.get("settings.panel").mount(panelContainer, {
    pluginId: env.ctx.pluginId,
    onCleanup: () => {},
  });
  assert.ok(env.getActiveTokens());
  assert.equal(wpContainer.children.length, 1);
  assert.equal(panelContainer.children.length, 1);
  assert.ok(doc.getElementById(WALLPAPER_STYLE_ID));
  assert.ok(doc.getElementById(PANEL_STYLE_ID));

  opticsPlugin.deactivate();

  assert.equal(env.getActiveTokens(), null, "Cycle 2: Tokens must be disposed on deactivate");
  assert.equal(wpContainer.children.length, 0, "Cycle 2: Wallpaper DOM must be cleared");
  assert.equal(panelContainer.children.length, 0, "Cycle 2: Settings panel DOM must be cleared");
  assert.equal(doc.getElementById(WALLPAPER_STYLE_ID), null, "Cycle 2: Wallpaper styles must be removed");
  assert.equal(doc.getElementById(PANEL_STYLE_ID), null, "Cycle 2: Panel styles must be removed");
  assert.equal(env.slots.size, 0, "Cycle 2: All slots must be unregistered");
  assert.deepEqual(env.getListenerCounts(), {
    settingsListeners: 0,
    themeListeners: 0,
  });
});

test("pack.mjs builds a valid .agplugin ZIP archive with v0.3.0 plugin.json and dist/*", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "optics-pack-test-"));
  const outFile = path.join(tmpDir, "optics-theme.agplugin");
  try {
    const res = packPlugin(pluginRoot, outFile);
    assert.ok(fs.existsSync(res.outputPath));
    const zipBuf = fs.readFileSync(res.outputPath);
    const entries = readZipEntryNames(zipBuf);
    const names = entries.map((e) => e.name).sort();

    assert.ok(names.includes("plugin.json"));
    assert.ok(names.includes("dist/index.mjs"));
    assert.ok(names.includes("dist/presets.mjs"));
    assert.ok(names.includes("dist/wallpaper.mjs"));
    assert.ok(names.includes("dist/settings-panel.mjs"));

    const packedManifest = JSON.parse(
      entries.find((e) => e.name === "plugin.json").data.toString("utf8"),
    );
    assert.equal(packedManifest.id, "com.antigravity.optics");
    assert.equal(packedManifest.version, "0.3.0");
    assert.equal(packedManifest.apiVersion, 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
