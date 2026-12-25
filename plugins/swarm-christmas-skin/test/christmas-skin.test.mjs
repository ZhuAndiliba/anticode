import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import christmasPlugin from "../dist/index.mjs";
import {
  DEFAULT_SETTINGS,
  PRESET_META,
  buildChristmasSwarmSkin,
  normalizeSettings,
  resolveEffectivePreset,
} from "../dist/skin.mjs";
import { PANEL_STYLE_ID } from "../dist/settings-panel.mjs";
import { packPlugin } from "../../../scripts/pack-plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");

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
    this.checked = false;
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

  dispatch(type) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ target: this, currentTarget: this });
    }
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
      return doc.head.queryAll((el) => el.id === id)[0] ?? null;
    },
  };
  doc.head = new MiniElement("head", doc);
  return doc;
}

function createMockContext(initialSettings = {}) {
  let settings = { ...initialSettings };
  let themeState = { resolved: "dark", motionLevel: "full" };
  const services = new Map();
  const slots = new Map();
  const notices = [];
  const themeListeners = new Set();
  const settingsListeners = new Set();
  const cleanups = [];

  const ctx = {
    apiVersion: 4,
    pluginId: "com.antigravity.swarm-christmas",
    hostVersion: "0.3.12",
    ui: {
      registerSlot(slotId, renderer) {
        slots.set(slotId, renderer);
        return {
          dispose() {
            if (slots.get(slotId) === renderer) slots.delete(slotId);
          },
        };
      },
      showNotice(msg, level) {
        notices.push({ msg, level });
      },
    },
    settings: {
      async getAll() {
        return { ...settings };
      },
      async set(patch) {
        settings = { ...settings, ...patch };
        for (const cb of settingsListeners) cb({ ...settings });
        return { ...settings };
      },
      onChange(cb) {
        settingsListeners.add(cb);
        return { dispose: () => settingsListeners.delete(cb) };
      },
    },
    theme: {
      getMode() {
        return { ...themeState };
      },
      onChange(cb) {
        themeListeners.add(cb);
        return { dispose: () => themeListeners.delete(cb) };
      },
    },
    services: {
      provide(name, impl) {
        services.set(name, impl);
        return {
          dispose() {
            if (services.get(name) === impl) services.delete(name);
          },
        };
      },
      use(name) {
        return services.get(name);
      },
    },
    onCleanup(fn) {
      cleanups.push(fn);
    },
  };

  return {
    ctx,
    services,
    slots,
    notices,
    setTheme(next) {
      themeState = { ...themeState, ...next };
      for (const cb of themeListeners) cb({ ...themeState });
    },
    runHostCleanups() {
      for (const fn of cleanups.splice(0).reverse()) fn();
    },
  };
}

test("manifest conforms to Plugin API 4 and packages cleanly into .agplugin", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"));
  assert.equal(manifest.apiVersion, 4);
  assert.equal(manifest.id, "com.antigravity.swarm-christmas");
  assert.equal(manifest.entry.frontend, "dist/index.mjs");
  assert.deepEqual(manifest.contributes.slots, ["settings.panel"]);
  assert.deepEqual(manifest.contributes.settingsSchema.properties.preset.enum, [
    "auto",
    "snowy-night",
    "winter-day",
  ]);
  assert.deepEqual(manifest.contributes.settingsSchema.properties.preset.enumLabels, [
    "跟随明暗",
    "雪夜彩灯",
    "暖冬雪昼",
  ]);
  assert.equal(manifest.contributes.settingsSchema.properties.preset.default, "auto");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-christmas-pack-"));
  try {
    const outFile = path.join(tmpDir, "swarm-christmas-skin.agplugin");
    const packed = packPlugin(pluginRoot, { out: outFile });
    assert.equal(fs.existsSync(outFile), true);
    assert.ok(packed.size > 0);
    assert.ok(packed.entryNames.includes("plugin.json"));
    assert.ok(packed.entryNames.includes("dist/index.mjs"));
    assert.ok(packed.entryNames.includes("dist/skin.mjs"));
    assert.ok(packed.entryNames.includes("dist/settings-panel.mjs"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildChristmasSwarmSkin generates valid presets, auto host-theme tracking, and non-blocking outer panel tokens", () => {
  assert.equal(DEFAULT_SETTINGS.preset, "auto");
  assert.ok(PRESET_META.some((p) => p.id === "auto" && p.name === "跟随明暗"));
  assert.equal(resolveEffectivePreset("auto", "dark"), "snowy-night");
  assert.equal(resolveEffectivePreset("auto", "light"), "winter-day");
  assert.equal(resolveEffectivePreset("snowy-night", "light"), "snowy-night");
  assert.equal(resolveEffectivePreset("winter-day", "dark"), "winter-day");

  const night = buildChristmasSwarmSkin(DEFAULT_SETTINGS, "dark");
  assert.equal(night.id, "christmas-snowy-night");
  assert.ok(night.badge.includes("圣诞"));
  assert.equal(night.particles.motion, "fall");
  assert.equal(night.particles.count, 140);
  assert.ok(night.environment.props.length >= 4);
  assert.ok(night.hive.decorations.length > 0);
  assert.ok(night.hive.emissiveDecorations.length === 8);
  assert.equal(night.bee.hats.length, 4);
  assert.ok(night.delivery?.boxes?.length > 0);
  assert.ok(night.panelTokens && night.panelTokens["--accent"]);

  // Auto preset follows light host mode to avoid dark-on-light contrast inversion
  const autoLight = buildChristmasSwarmSkin(DEFAULT_SETTINGS, "light");
  assert.equal(autoLight.id, "christmas-winter-day");
  assert.ok(autoLight.badge.includes("暖冬"));
  assert.notEqual(autoLight.sceneTokens["--swarm-scene-bg"], night.sceneTokens["--swarm-scene-bg"]);

  // Outer panel tokens must never clobber host surface tokens so optics-theme wallpapers shine through
  for (const skin of [night, autoLight]) {
    assert.equal(skin.panelTokens["--bg-canvas"], undefined);
    assert.equal(skin.panelTokens["--bg-surface"], undefined);
    assert.equal(skin.panelTokens["--bg-subtle"], undefined);
    assert.equal(skin.panelTokens["--bg-elevated"], undefined);
    assert.ok(
      skin.panelTokens["--swarm-panel-header-bg"].includes("color-mix("),
      "header background should blend with host surface via color-mix instead of opaque hex blocks",
    );
    assert.ok(skin.panelTokens["--border-default"]);
    assert.ok(skin.panelTokens["--accent"]);
  }
  assert.notEqual(night.panelTokens["--accent"], autoLight.panelTokens["--accent"]);
  assert.notEqual(
    night.panelTokens["--swarm-panel-header-bg"],
    autoLight.panelTokens["--swarm-panel-header-bg"],
  );

  // Explicit legacy presets remain 100% compatible regardless of host polarity
  const forcedNightOnLight = buildChristmasSwarmSkin({ preset: "snowy-night" }, "light");
  assert.equal(forcedNightOnLight.id, "christmas-snowy-night");

  const day = buildChristmasSwarmSkin(
    {
      preset: "winter-day",
      snowfall: "heavy",
      deliveryStyle: "snowball",
      twinkleLights: false,
      themeOuterPanel: false,
    },
    "light",
  );
  assert.equal(day.id, "christmas-winter-day");
  assert.equal(day.particles.count, 240);
  assert.equal(day.panelTokens, undefined);
  assert.equal(day.hive.emissiveDecorations[0].twinkle, undefined);
  assert.ok(day.delivery.splashColors.includes(0xffffff));

  const honeyMode = buildChristmasSwarmSkin({ snowfall: "off", deliveryStyle: "honey" }, "light");
  assert.equal(honeyMode.id, "christmas-winter-day");
  assert.equal(honeyMode.particles.count, 0);
  assert.equal(honeyMode.delivery, undefined);
  assert.equal(honeyMode.panelTokens["--bg-elevated"], undefined);
  assert.equal(honeyMode.panelTokens["--accent"], "#c93338");

  assert.deepEqual(normalizeSettings({ preset: "invalid", snowfall: 123 }), DEFAULT_SETTINGS);
});

test("plugin lifecycle activates, reacts to settings/theme/panel actions, and cleans up across 2 rounds", async () => {
  const doc = createMiniDocument();

  for (let round = 1; round <= 2; round += 1) {
    const mock = createMockContext({ preset: "snowy-night" });
    await christmasPlugin.activate(mock.ctx);

    const provider = mock.services.get("swarm.skin");
    assert.ok(provider, `round ${round}: swarm.skin service must be registered`);
    assert.equal(provider.getSkin().id, "christmas-snowy-night");

    let notifyCount = 0;
    const unsub = provider.subscribe(() => {
      notifyCount += 1;
    });

    // Mount settings panel and interact with controls
    const slot = mock.slots.get("settings.panel");
    assert.ok(slot, `round ${round}: settings.panel slot must be registered`);
    const container = doc.createElement("div");
    const slotCleanups = [];
    const teardown = slot.mount(container, {
      pluginId: "com.antigravity.swarm-christmas",
      onCleanup: (fn) => slotCleanups.push(fn),
    });
    assert.ok(doc.getElementById(PANEL_STYLE_ID), "panel style should be injected");

    const autoBtn = container.queryAll((el) => el.getAttribute("data-preset-id") === "auto")[0];
    assert.ok(autoBtn, "auto preset card should be rendered in settings panel");
    autoBtn.dispatch("click");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(provider.getSkin().id, "christmas-snowy-night");
    assert.equal(autoBtn.getAttribute("data-resolved-preset"), "snowy-night");

    // Host theme switch updates both auto-tracked scene preset and outer panel accents without covering wallpaper
    const beforeLightHeader = provider.getSkin().panelTokens["--swarm-panel-header-bg"];
    mock.setTheme({ resolved: "light" });
    const lightSkin = provider.getSkin();
    assert.equal(lightSkin.id, "christmas-winter-day");
    assert.equal(autoBtn.getAttribute("data-resolved-preset"), "winter-day");
    assert.notEqual(beforeLightHeader, lightSkin.panelTokens["--swarm-panel-header-bg"]);
    assert.equal(lightSkin.panelTokens["--bg-canvas"], undefined);
    assert.equal(lightSkin.panelTokens["--bg-surface"], undefined);
    assert.equal(lightSkin.panelTokens["--bg-subtle"], undefined);

    // Switching back to dark automatically returns to snowy-night
    mock.setTheme({ resolved: "dark" });
    assert.equal(provider.getSkin().id, "christmas-snowy-night");
    assert.equal(autoBtn.getAttribute("data-resolved-preset"), "snowy-night");

    // Explicit winter-day override still works cleanly
    const dayBtn = container.queryAll((el) => el.getAttribute("data-preset-id") === "winter-day")[0];
    assert.ok(dayBtn);
    dayBtn.dispatch("click");
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(provider.getSkin().id, "christmas-winter-day");
    assert.ok(notifyCount >= 1);

    // Toggle outer panel off
    const outerToggle = container.queryAll((el) => el.getAttribute("data-setting-key") === "themeOuterPanel")[0];
    outerToggle.checked = false;
    outerToggle.dispatch("change");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(provider.getSkin().panelTokens, undefined);

    unsub();
    teardown?.();
    await christmasPlugin.deactivate();
    mock.runHostCleanups();

    assert.equal(mock.services.has("swarm.skin"), false);
    assert.equal(mock.slots.has("settings.panel"), false);
    assert.equal(doc.getElementById(PANEL_STYLE_ID), null);
    assert.equal(container.children.length, 0);
  }
});
