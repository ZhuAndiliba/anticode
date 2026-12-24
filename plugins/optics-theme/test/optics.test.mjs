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
  buildThemeTokens,
  normalizeSettings,
} from "../dist/presets.mjs";
import {
  BUILTIN_WALLPAPERS,
  CUSTOM_WALLPAPER_KEY,
  WALLPAPER_STYLE_ID,
  extractPaletteFromRgba,
} from "../dist/wallpaper.mjs";
import { PANEL_STYLE_ID } from "../dist/settings-panel.mjs";
import { packPlugin } from "../scripts/pack.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pluginRoot, "..", "..");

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
  // Parse ZIP End of Central Directory & Central Directory entries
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

    // Verify local header & decompressability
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

test("optics plugin.json matches Plugin API 4 schema and references real entry", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"),
  );
  assert.equal(manifest.apiVersion, 4);
  assert.equal(manifest.id, "com.antigravity.optics");
  assert.equal(manifest.name, "主题与壁纸");
  assert.equal(manifest.version, "0.2.0");
  assert.equal(manifest.category, "appearance");
  assert.equal(manifest.entry.frontend, "dist/index.mjs");
  assert.deepEqual(manifest.permissions, ["theme.tokens", "storage.plugin"]);

  assert.deepEqual(manifest.contributes.slots, ["wallpaper", "settings.panel"]);

  const props = manifest.contributes.settingsSchema.properties;
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    assert.ok(props[key], `settingsSchema missing key: ${key}`);
  }
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.entry.frontend)));
});

test("all tokens emitted by theme presets, accent tones, corners, and bubbles match src/styles/tokens.css", () => {
  const tokensCssPath = path.join(repoRoot, "src", "styles", "tokens.css");
  const cssText = fs.readFileSync(tokensCssPath, "utf8");
  const definedVars = new Set(cssText.match(/--[a-z0-9-]+(?=\s*:)/gi) || []);

  // Pure default returns null (zero inline overrides)
  assert.equal(buildThemeTokens(DEFAULT_SETTINGS, "dark"), null);
  assert.equal(buildThemeTokens(DEFAULT_SETTINGS, "light"), null);

  // Legacy preset IDs migrate seamlessly to v0.2 curated presets
  assert.equal(normalizeSettings({ preset: "aurora-glass" }).preset, "aurora");
  assert.equal(normalizeSettings({ preset: "warm-atelier" }).preset, "vesper");
  assert.equal(normalizeSettings({ preset: "midnight-ocean" }).preset, "kanagawa");
  assert.equal(normalizeSettings({ preset: "cyber-minimal" }).preset, "everforest");

  const fakeCustomWp = {
    dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    swatches: [
      { label: "月光冰银", primary: "#96BCD8", lightPrimary: "#1D4ED8", aura2: "#E6B580", lightAura2: "#D97706" },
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
          backdropBlur: 12,
          accentTone: preset.id === "vesper" ? "iris" : "follow",
          cornerStyle: preset.id === "kanagawa" ? "soft" : preset.id === "everforest" ? "sharp" : "balanced",
          userBubbleTint: preset.id === "aurora",
          userBubblePreset: "ocean",
        },
        mode,
        fakeCustomWp,
      );
      assert.ok(tokens, `Expected tokens for ${preset.id} (${mode})`);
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
  // Bright cyan-teal pixels -> light tone + cyan/teal primary bucket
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

test("optics activates, switches presets across light/dark modes, and updates wallpaper & motion", async () => {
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

  // Switch to aurora via visual gallery card click in settings panel
  const auroraBtn = panelContainer.queryAll(
    (el) => el.getAttribute("data-preset-id") === "aurora",
  )[0];
  assert.ok(auroraBtn);
  auroraBtn.click();
  await new Promise((r) => setTimeout(r, 10));

  const darkTokens = env.getActiveTokens();
  assert.ok(darkTokens);
  assert.equal(darkTokens["--accent"], "#2DD4BF");
  assert.equal(darkTokens["--backdrop-blur"], "14px");
  assert.ok(Number(darkTokens["--surface-alpha"]) < 1);

  // Switch host resolved theme to light -> tokens auto-update
  env.emitHostThemeChange({ resolved: "light" });
  const lightTokens = env.getActiveTokens();
  assert.ok(lightTokens);
  assert.equal(lightTokens["--accent"], "#0D9488");

  // Override accent tone, corner style, and user bubble tint
  await env.ctx.settings.set({
    accentTone: "iris",
    cornerStyle: "soft",
    userBubbleTint: true,
    userBubblePreset: "plum",
  });
  const refined = env.getActiveTokens();
  assert.equal(refined["--accent"], "#7C3AED");
  assert.equal(refined["--radius-lg"], "15px");
  assert.match(refined["--user-bubble-bg"], /^rgba\(/);

  // Select every built-in wallpaper and verify DOM
  for (const wp of BUILTIN_WALLPAPERS.filter((w) => w.id !== "none")) {
    await env.ctx.settings.set({ wallpaper: wp.id, wallpaperOpacity: 64 });
    const wpRoot = wpContainer.children[0];
    assert.ok(wpRoot, `Expected wallpaper root for ${wp.id}`);
    assert.equal(wpRoot.getAttribute("data-optics-wallpaper"), wp.id);
    assert.equal(wpRoot.style.opacity, "0.64");
  }

  // Reduced motion updates host motionLevel and wallpaper data attribute
  await env.ctx.settings.set({ motionLevel: "reduced", codeLigatures: false });
  assert.equal(env.getMode().motionLevel, "reduced");
  assert.equal(wpContainer.children[0].getAttribute("data-optics-motion"), "reduced");
  assert.equal(env.getActiveTokens()["--code-ligatures"], "none");

  // Reset defaults via button restores stock null tokens and clears wallpaper
  const resetBtn = panelContainer.queryAll(
    (el) => el.getAttribute("data-action") === "reset-defaults",
  )[0];
  assert.ok(resetBtn);
  resetBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.getActiveTokens(), null);
  assert.equal(wpContainer.children.length, 0);

  wpTeardown();
  panelTeardown();
  opticsPlugin.deactivate();
});

test("optics uploads custom wallpaper to storage.plugin (not settings.json), renders it, and clears cleanly", async () => {
  const env = createMockContext();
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

  // Tiny valid 1x1 PNG DataURL uploaded via settings panel <input type="file">
  const sampleDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  const fileInput = panelContainer.queryAll(
    (el) => el.getAttribute("data-action") === "custom-wallpaper-input",
  )[0];
  assert.ok(fileInput);

  fileInput.files = [{
    dataUrl: sampleDataUrl,
    name: "studio.png",
    swatches: [
      { label: "月光冰银", primary: "#96BCD8", lightPrimary: "#1D4ED8", aura2: "#E6B580", lightAura2: "#D97706" },
      { label: "散景流金", primary: "#E8B77D", lightPrimary: "#B45309", aura2: "#8EB4D0", lightAura2: "#0284C7" },
    ],
  }];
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

  // Switching extracted swatch updates accent immediately; contain mode adds blurred backdrop
  await env.ctx.settings.set({ wallpaperSwatch: 1, wallpaperFit: "contain", wallpaperBlur: 6 });
  assert.equal(env.getActiveTokens()["--accent"], "#E8B77D");
  const imgs = wpContainer.queryAll((el) => el.tagName === "IMG");
  assert.equal(imgs.length, 2, "Expected backdrop + main <img> in contain fit mode");
  assert.equal(imgs[1].src, sampleDataUrl);
  assert.equal(imgs[1].style.objectFit, "contain");
  assert.equal(imgs[1].style.filter, "blur(6px)");

  // Reject invalid format via file input (surfaces inline error message)
  fileInput.files = [{ dataUrl: "not-a-data-url", name: "bad.txt" }];
  fileInput.dispatch("change");
  await new Promise((r) => setTimeout(r, 15));
  const statusMsg = panelContainer.queryAll(
    (el) => el.className === "optics-status-msg",
  )[0];
  assert.equal(statusMsg.getAttribute("data-level"), "error");
  assert.match(statusMsg.textContent, /无效的图片 DataURL 格式/);

  // Clear custom wallpaper button deletes from storage.plugin and empties DOM
  const clearBtn = panelContainer.queryAll(
    (el) => el.getAttribute("data-action") === "clear-wallpaper",
  )[0];
  assert.ok(clearBtn);
  clearBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(env.kv.has(CUSTOM_WALLPAPER_KEY), false);
  assert.equal(env.getSettings().wallpaper, "none");
  assert.equal(wpContainer.children.length, 0);

  opticsPlugin.deactivate();
});

test("optics deactivate() cleans up tokens, DOM, styles, and listeners cleanly across re-enable cycles", async () => {
  const env = createMockContext({
    initialSettings: {
      preset: "cyber-minimal",
      wallpaper: "aurora-mesh",
      wallpaperOpacity: 70,
      backdropBlur: 10,
      surfaceOpacity: 85,
      codeLigatures: true,
      motionLevel: "full",
    },
  });
  const doc = createMiniDocument();
  const wpContainer = doc.createElement("div");
  const panelContainer = doc.createElement("div");

  // Cycle 1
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
  assert.equal(wpContainer.children.length, 1);
  assert.equal(panelContainer.children.length, 1);
  assert.ok(doc.getElementById(WALLPAPER_STYLE_ID));
  assert.ok(doc.getElementById(PANEL_STYLE_ID));

  opticsPlugin.deactivate();

  assert.equal(env.getActiveTokens(), null, "Tokens must be disposed on deactivate");
  assert.equal(wpContainer.children.length, 0, "Wallpaper DOM must be cleared");
  assert.equal(panelContainer.children.length, 0, "Settings panel DOM must be cleared");
  assert.equal(doc.getElementById(WALLPAPER_STYLE_ID), null, "Wallpaper styles must be removed");
  assert.equal(doc.getElementById(PANEL_STYLE_ID), null, "Panel styles must be removed");
  assert.equal(env.slots.size, 0, "All slots must be unregistered");
  assert.deepEqual(env.getListenerCounts(), {
    settingsListeners: 0,
    themeListeners: 0,
  });

  // Cycle 2 (re-enable without duplicate listeners or leaked state)
  await opticsPlugin.activate(env.ctx);
  assert.equal(env.slots.size, 2);
  assert.deepEqual(env.getListenerCounts(), {
    settingsListeners: 1,
    themeListeners: 1,
  });
  opticsPlugin.deactivate();
  assert.equal(env.getActiveTokens(), null);
  assert.equal(env.slots.size, 0);
});

test("pack.mjs builds a valid .agplugin ZIP archive with plugin.json and dist/*", () => {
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
    assert.equal(packedManifest.apiVersion, 4);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
