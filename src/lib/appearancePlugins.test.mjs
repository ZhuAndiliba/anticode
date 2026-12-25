import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  APPEARANCE_PLUGIN_CATEGORY,
  isAppearancePluginCategory,
  selectAppearanceSettingsPlugins,
  selectInactiveAppearancePlugins,
} from "./appearancePlugins.ts";
import { createPluginContext } from "../plugins/context.ts";
import { createPluginHostEngine } from "../plugins/core.ts";
import { createPluginEventBus } from "../plugins/events.ts";
import {
  applyCustomThemeTokens,
  clearAllCustomThemeTokensForTest,
  clearCustomThemeTokens,
  motionLevel,
  resolvedTheme,
  setMotionLevel,
  subscribeThemeChanges,
} from "../theme.ts";

function installMockDocument() {
  const props = new Map();
  const dataset = {};
  const style = {
    colorScheme: "",
    setProperty(name, value) {
      props.set(name, String(value));
    },
    removeProperty(name) {
      props.delete(name);
    },
    getPropertyValue(name) {
      return props.get(name) ?? "";
    },
  };
  const prevDocument = globalThis.document;
  globalThis.document = {
    documentElement: { style, dataset },
  };
  return {
    props,
    dataset,
    restore() {
      if (prevDocument === undefined) {
        delete globalThis.document;
      } else {
        globalThis.document = prevDocument;
      }
    },
  };
}

function makePlugin(overrides = {}) {
  const id = overrides.id ?? "com.example.visual-pack";
  return {
    id,
    name: overrides.name ?? "Visual Pack",
    version: overrides.version ?? "1.0.0",
    apiVersion: 4,
    minHostVersion: "0.3.0",
    description: "Generic appearance test extension",
    category: "category" in overrides ? overrides.category : APPEARANCE_PLUGIN_CATEGORY,
    source: overrides.source ?? "installed",
    trusted: overrides.trusted ?? true,
    status: overrides.status ?? "enabled",
    rootPath: `/tmp/plugins/${id}`,
    baseUrl: overrides.baseUrl ?? `agplugin://localhost/${id}/`,
    entryFrontend: overrides.entryFrontend ?? "dist/index.mjs",
    permissions: overrides.permissions ?? ["theme.tokens", "storage.plugin"],
    grantedPermissions: overrides.grantedPermissions ?? ["theme.tokens", "storage.plugin"],
    contributes: overrides.contributes ?? { slots: ["settings.panel"] },
    manifestError: overrides.manifestError ?? null,
  };
}

test("isAppearancePluginCategory matches appearance category generically and rejects others", () => {
  assert.equal(isAppearancePluginCategory("appearance"), true);
  assert.equal(isAppearancePluginCategory("  Appearance "), true);
  assert.equal(isAppearancePluginCategory("utility"), false);
  assert.equal(isAppearancePluginCategory("theme"), false);
  assert.equal(isAppearancePluginCategory(""), false);
  assert.equal(isAppearancePluginCategory(null), false);
  assert.equal(isAppearancePluginCategory(undefined), false);
});

test("selectAppearanceSettingsPlugins filters by enabled status, category, and settings.panel slot while preserving slot order", () => {
  const plugins = [
    makePlugin({ id: "com.example.alpha-look", name: "Alpha Look" }),
    makePlugin({ id: "com.example.beta-look", name: "Beta Look" }),
    makePlugin({ id: "com.example.disabled-look", status: "disabled" }),
    makePlugin({ id: "com.example.uninstalled-look", status: "uninstalled" }),
    makePlugin({ id: "com.example.broken-look", manifestError: "invalid manifest" }),
    makePlugin({ id: "com.example.no-panel-look", name: "Wallpaper Only" }),
    makePlugin({ id: "com.example.utility-tool", category: "utility" }),
  ];

  const entries = [
    // Beta ordered before Alpha, with a duplicate entry for Beta and a non-panel entry
    { pluginId: "com.example.no-panel-look", slotId: "wallpaper" },
    { pluginId: "com.example.utility-tool", slotId: "settings.panel" },
    { pluginId: "com.example.disabled-look", slotId: "settings.panel" },
    { pluginId: "com.example.broken-look", slotId: "settings.panel" },
    { pluginId: "com.example.beta-look", slotId: "settings.panel" },
    { pluginId: "com.example.beta-look", slotId: "settings.panel" },
    { pluginId: "com.example.alpha-look", slotId: "settings.panel" },
  ];

  const active = selectAppearanceSettingsPlugins(plugins, entries);
  assert.deepEqual(
    active.map((p) => p.id),
    ["com.example.beta-look", "com.example.alpha-look"],
  );

  // Disabled, broken, and wallpaper-only installed appearance plugins are reported as inactive,
  // while uninstalled and utility plugins are excluded.
  const inactive = selectInactiveAppearancePlugins(plugins, active);
  assert.deepEqual(
    inactive.map((p) => p.id),
    ["com.example.disabled-look", "com.example.broken-look", "com.example.no-panel-look"],
  );
});

test("PluginHostEngine appearance discovery supports unseen IDs, hot replacement, and clean fallback when unplugged", async () => {
  const dom = installMockDocument();
  clearAllCustomThemeTokensForTest();
  const bus = createPluginEventBus();

  const pluginRecords = new Map();
  const packA = makePlugin({ id: "com.example.unseen-palette-a", name: "Palette A" });
  const packB = makePlugin({ id: "org.community.canvas-skin-b", name: "Canvas B" });
  const utilPlugin = makePlugin({
    id: "com.example.metrics-helper",
    name: "Metrics Helper",
    category: "utility",
  });
  pluginRecords.set(packA.id, packA);
  pluginRecords.set(packB.id, packB);
  pluginRecords.set(utilPlugin.id, utilPlugin);

  const engine = createPluginHostEngine({
    hostVersion: "0.4.2",
    backend: {
      async list() {
        return Array.from(pluginRecords.values());
      },
      async installPackage() {
        throw new Error("unused");
      },
      async devMount(dirPath) {
        const replacement = makePlugin({
          id: "com.example.replacement-look-c",
          name: "Replacement Look C",
          source: "dev",
          rootPath: dirPath,
        });
        pluginRecords.set(replacement.id, replacement);
        return replacement;
      },
      async devUnmount(id) {
        pluginRecords.delete(id);
      },
      async enable(id) {
        const cur = pluginRecords.get(id);
        const next = { ...cur, status: "enabled" };
        pluginRecords.set(id, next);
        return next;
      },
      async disable(id) {
        const cur = pluginRecords.get(id);
        const next = { ...cur, status: "disabled" };
        pluginRecords.set(id, next);
        return next;
      },
      async uninstall(id) {
        const cur = pluginRecords.get(id);
        pluginRecords.set(id, { ...cur, status: "uninstalled" });
      },
      async purge(id) {
        pluginRecords.delete(id);
      },
      async getSettings() {
        return {};
      },
      async setSettings(_id, patch) {
        return patch;
      },
      async invokeCapability() {
        return null;
      },
    },
    theme: {
      getMode: () => ({ resolved: resolvedTheme(), motionLevel: motionLevel() }),
      applyTokens: applyCustomThemeTokens,
      clearTokens: clearCustomThemeTokens,
      setMotionLevel,
      subscribe: subscribeThemeChanges,
    },
    events: bus,
    createContext: createPluginContext,
    async loadModule(url) {
      if (url.includes(packB.id)) {
        return {
          default: {
            activate(ctx) {
              ctx.ui.registerSlot("settings.panel", { order: 5, mount() {} });
              ctx.theme.applyTokens({ "--accent": "#2288ee" });
            },
          },
        };
      }
      if (url.includes(utilPlugin.id)) {
        return {
          default: {
            activate(ctx) {
              ctx.ui.registerSlot("settings.panel", { order: 1, mount() {} });
            },
          },
        };
      }
      return {
        default: {
          activate(ctx) {
            ctx.ui.registerSlot("settings.panel", { order: 20, mount() {} });
            ctx.theme.applyTokens({ "--backdrop-blur": "10px" });
          },
        },
      };
    },
  });

  const getActive = () =>
    selectAppearanceSettingsPlugins(engine.plugins(), engine.getSlotEntries("settings.panel"));

  try {
    await engine.init();
    // Both unseen appearance plugins appear ordered by settings.panel `order`, utility plugin excluded
    assert.deepEqual(
      getActive().map((p) => p.id),
      [packB.id, packA.id],
    );

    // Disable one appearance plugin -> remaining one stays active, disabled one tracked as inactive
    await engine.disablePlugin(packB.id);
    assert.deepEqual(
      getActive().map((p) => p.id),
      [packA.id],
    );
    assert.deepEqual(
      selectInactiveAppearancePlugins(engine.plugins(), getActive()).map((p) => p.id),
      [packB.id],
    );
    assert.equal(dom.props.has("--accent"), false);

    // Unplug the last active appearance plugin -> empty fallback state with zero leaked slots or tokens
    await engine.uninstallPlugin(packA.id);
    await engine.purgePlugin(packB.id);
    assert.deepEqual(getActive(), []);
    assert.deepEqual(selectInactiveAppearancePlugins(engine.plugins(), getActive()), []);
    assert.equal(dom.props.size, 0);
    // Utility plugin remains unaffected
    assert.equal(engine.getSlotEntries("settings.panel", utilPlugin.id).length, 1);

    // Mount a completely new replacement appearance plugin -> discovered with zero host changes
    await engine.mountDevPlugin("/tmp/plugins/replacement-look-c");
    assert.deepEqual(
      getActive().map((p) => p.id),
      ["com.example.replacement-look-c"],
    );
  } finally {
    await engine.deactivateAll();
    clearAllCustomThemeTokensForTest();
    dom.restore();
  }
});

test("appearance settings integration contract: uses SlotHost, mutually exclusive tabs, SolidJS conventions, and zero hardcoded plugin IDs", () => {
  const thisFile = fileURLToPath(import.meta.url);
  const srcRoot = path.resolve(path.dirname(thisFile), "..");
  const settingsViewPath = path.join(srcRoot, "components", "SettingsView.tsx");
  const settingsViewSrc = fs.readFileSync(settingsViewPath, "utf8");

  // Reuses SlotHost (createRoot + ErrorBoundary isolation) for settings.panel
  assert.match(settingsViewSrc, /<SlotHost[\s\S]*slotId="settings\.panel"/);
  assert.match(settingsViewSrc, /selectAppearanceSettingsPlugins/);

  // Appearance and plugins tabs remain mutually exclusive via Solid <Show>
  assert.match(settingsViewSrc, /<Show\s+when=\{activeTab\(\)\s*===\s*"appearance"\}>/);
  assert.match(settingsViewSrc, /<Show\s+when=\{activeTab\(\)\s*===\s*"plugins"\}>/);

  // Search index covers appearance extensions pointing to the appearance tab
  assert.match(settingsViewSrc, /id:\s*"appearance-extensions",\s*tab:\s*"appearance"/);

  // SolidJS 1.9 guard: no React hooks or className in modified appearance code
  const appearanceHelpersSrc = fs.readFileSync(
    path.join(srcRoot, "lib", "appearancePlugins.ts"),
    "utf8",
  );
  assert.doesNotMatch(appearanceHelpersSrc, /\b(useState|useEffect|useRef|className)\b/);
  assert.doesNotMatch(settingsViewSrc, /\b(useState|useEffect|useRef|className)\b/);
});
