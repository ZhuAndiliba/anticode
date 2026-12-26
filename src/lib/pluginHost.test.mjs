import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createPluginContext, resolvePluginAssetUrl } from "../plugins/context.ts";
import { comparePluginSemver, createPluginHostEngine } from "../plugins/core.ts";
import { createPluginEventBus } from "../plugins/events.ts";
import {
  ALLOWED_THEME_TOKENS,
  applyCustomThemeTokens,
  clearAllCustomThemeTokensForTest,
  clearCustomThemeTokens,
  getAppliedCustomThemeTokens,
  motionLevel,
  onThemeChange,
  resolvedTheme,
  setMotionLevel,
  setThemeMode,
  subscribeThemeChanges,
} from "../theme.ts";

// Minimal DOM stub for `:root` inline style & dataset verification in Node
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
    style,
    restore() {
      if (prevDocument === undefined) {
        delete globalThis.document;
      } else {
        globalThis.document = prevDocument;
      }
    },
  };
}

function makeMockPluginInfo(overrides = {}) {
  const id = overrides.id ?? "com.test.canary-999";
  return {
    id,
    name: overrides.name ?? "Canary Test Plugin",
    version: overrides.version ?? "1.0.0",
    apiVersion: 4,
    minHostVersion: "0.3.0",
    description: "Unseen canary plugin for lifecycle verification",
    category: "utility",
    source: overrides.source ?? "dev",
    trusted: overrides.trusted ?? false,
    status: overrides.status ?? "enabled",
    rootPath: `/tmp/plugins/${id}`,
    baseUrl: overrides.baseUrl ?? `agplugin://localhost/${id}/`,
    entryFrontend: overrides.entryFrontend ?? "dist/index.mjs",
    permissions: overrides.permissions ?? ["theme.tokens", "storage.plugin"],
    grantedPermissions: overrides.grantedPermissions ?? ["theme.tokens", "storage.plugin"],
    contributes: overrides.contributes ?? {},
    manifestError: overrides.manifestError ?? null,
  };
}

// ============================================================================
// 1. Theme Hooks: Allowlist, Injection Defense, Multi-Owner Stack, Motion
// ============================================================================

test("theme.ts filters theme tokens by allowlist and blocks unsafe CSS values", () => {
  const dom = installMockDocument();
  clearAllCustomThemeTokensForTest();
  try {
    assert.equal(ALLOWED_THEME_TOKENS.has("--surface-alpha"), true);
    assert.equal(ALLOWED_THEME_TOKENS.has("--backdrop-blur"), true);
    assert.equal(ALLOWED_THEME_TOKENS.has("--ambient-gradient"), true);

    const accepted = applyCustomThemeTokens("owner-a", {
      "--surface-alpha": "0.82",
      "--backdrop-blur": "14px",
      "--ambient-gradient": "radial-gradient(circle at 20% 20%, rgba(90, 140, 255, 0.25), transparent 60%)",
      "--not-in-allowlist": "red",
      "background": "red",
      "--accent": "#fff; } body { display: none",
      "--bg-canvas": "url(javascript:alert(1))",
    });

    assert.deepEqual(accepted.sort(), [
      "--ambient-gradient",
      "--backdrop-blur",
      "--surface-alpha",
    ]);
    assert.equal(dom.props.get("--surface-alpha"), "0.82");
    assert.equal(dom.props.get("--backdrop-blur"), "14px");
    assert.equal(dom.props.has("--not-in-allowlist"), false);
    assert.equal(dom.props.has("--accent"), false);
    assert.equal(dom.props.has("--bg-canvas"), false);
  } finally {
    clearAllCustomThemeTokensForTest();
    dom.restore();
  }
});

test("theme.ts maintains a multi-owner token stack and rolls back cleanly on clear", () => {
  const dom = installMockDocument();
  clearAllCustomThemeTokensForTest();
  try {
    applyCustomThemeTokens("plugin-a", {
      "--accent": "#3366ff",
      "--backdrop-blur": "8px",
    });
    applyCustomThemeTokens("plugin-b", {
      "--accent": "#ff6633",
      "--surface-alpha": "0.75",
    });

    assert.equal(dom.props.get("--accent"), "#ff6633");
    assert.equal(dom.props.get("--backdrop-blur"), "8px");
    assert.equal(dom.props.get("--surface-alpha"), "0.75");

    // Removing top owner restores lower owner's --accent and removes --surface-alpha
    clearCustomThemeTokens("plugin-b");
    assert.equal(dom.props.get("--accent"), "#3366ff");
    assert.equal(dom.props.get("--backdrop-blur"), "8px");
    assert.equal(dom.props.has("--surface-alpha"), false);

    // Removing last owner leaves zero inline style overrides
    clearCustomThemeTokens("plugin-a");
    assert.equal(dom.props.size, 0);
    assert.deepEqual(getAppliedCustomThemeTokens(), {});
  } finally {
    clearAllCustomThemeTokensForTest();
    dom.restore();
  }
});

test("theme.ts exposes setMotionLevel, motionLevel accessor, and subscribeThemeChanges", () => {
  const dom = installMockDocument();
  try {
    const snapshots = [];
    const unsub1 = subscribeThemeChanges((snap) => snapshots.push({ ...snap }));
    const unsub2 = onThemeChange(() => {});
    assert.equal(typeof unsub2, "function");

    setThemeMode("dark");
    setMotionLevel("reduced");
    assert.equal(resolvedTheme(), "dark");
    assert.equal(motionLevel(), "reduced");
    assert.equal(dom.dataset.theme, "dark");
    assert.equal(dom.dataset.motionLevel, "reduced");

    setMotionLevel("full");
    assert.equal(motionLevel(), "full");
    assert.equal(dom.dataset.motionLevel, "full");
    assert.ok(snapshots.some((s) => s.motionLevel === "reduced"));
    assert.ok(snapshots.some((s) => s.motionLevel === "full"));

    const countBefore = snapshots.length;
    unsub1();
    unsub2();
    setThemeMode("light");
    assert.equal(snapshots.length, countBefore);
  } finally {
    setMotionLevel("full");
    setThemeMode("system");
    dom.restore();
  }
});

// ============================================================================
// 2. PluginContext Freezing, Asset URL Guard & Permission Gating
// ============================================================================

test("PluginContext is deeply frozen, never leaks invoke, and enforces theme.tokens permission", () => {
  const dom = installMockDocument();
  clearAllCustomThemeTokensForTest();
  try {
    const unprivilegedInfo = makeMockPluginInfo({
      id: "com.test.unprivileged",
      permissions: ["storage.plugin"],
      grantedPermissions: ["storage.plugin"],
    });

    const cleanups = [];
    const ctx = createPluginContext({
      info: unprivilegedInfo,
      hostVersion: "0.3.0",
      registerSlot: () => () => {},
      registerView: () => () => {},
      openView: () => {},
      showNotice: () => {},
      getSettings: async () => ({}),
      setSettings: async (_id, patch) => patch,
      subscribeSettings: () => () => {},
      getThemeMode: () => ({ resolved: "dark", motionLevel: "full" }),
      applyThemeTokens: applyCustomThemeTokens,
      clearThemeTokens: clearCustomThemeTokens,
      setMotionLevel,
      subscribeTheme: subscribeThemeChanges,
      subscribeEvent: () => () => {},
      provideService: () => () => {},
      useService: () => undefined,
      invokeCapability: async () => null,
      registerCleanup: (fn) => cleanups.push(fn),
    });

    // Frozen top-level & every nested namespace
    assert.equal(Object.isFrozen(ctx), true);
    assert.equal(Object.isFrozen(ctx.ui), true);
    assert.equal(Object.isFrozen(ctx.settings), true);
    assert.equal(Object.isFrozen(ctx.theme), true);
    assert.equal(Object.isFrozen(ctx.events), true);
    assert.equal(Object.isFrozen(ctx.services), true);
    assert.equal(Object.isFrozen(ctx.bridge), true);
    assert.equal("invoke" in ctx, false);
    assert.throws(() => {
      // @ts-expect-error verifying runtime immutability
      ctx.apiVersion = 999;
    }, TypeError);

    // Permission check blocks theme.applyTokens without theme.tokens
    assert.throws(
      () => ctx.theme.applyTokens({ "--accent": "#ff0000" }),
      /Permission denied.*theme\.tokens/,
    );
    assert.deepEqual(getAppliedCustomThemeTokens(), {});

    // Asset URL resolution & path traversal blocking
    assert.equal(
      resolvePluginAssetUrl("agplugin://localhost/com.test.a/", "assets/bg.svg"),
      "agplugin://localhost/com.test.a/assets/bg.svg",
    );
    assert.equal(
      resolvePluginAssetUrl("http://agplugin.localhost/com.test.a/", "dist/style.css"),
      "http://agplugin.localhost/com.test.a/dist/style.css",
    );
    assert.throws(() => ctx.assetUrl("../other-plugin/secret.json"), /traverse/);
    assert.throws(() => ctx.assetUrl("/etc/passwd"), /relative/);
    assert.throws(() => ctx.assetUrl("https://evil.example/a.js"), /relative/);
  } finally {
    clearAllCustomThemeTokensForTest();
    dom.restore();
  }
});

// ============================================================================
// 3. Full PluginHostEngine Lifecycle: Canary, Enable/Disable x2, Timeout, Fault Isolation
// ============================================================================

test("PluginHostEngine activates unseen canary plugin, cleans up on disable, and avoids duplicates across 2 enable cycles", async () => {
  const dom = installMockDocument();
  clearAllCustomThemeTokensForTest();
  const bus = createPluginEventBus();

  const loadedUrls = [];
  const lifecycleLog = [];
  const pluginRecords = new Map();
  const pluginSettingsStore = new Map();

  const canaryId = "com.test.canary-999";
  pluginRecords.set(canaryId, makeMockPluginInfo({ id: canaryId }));

  const engine = createPluginHostEngine({
    hostVersion: "0.3.0",
    backend: {
      async list() {
        return Array.from(pluginRecords.values());
      },
      async installPackage() {
        throw new Error("not used");
      },
      async devMount(dirPath) {
        const info = makeMockPluginInfo({ id: canaryId, rootPath: dirPath, status: "enabled" });
        pluginRecords.set(canaryId, info);
        return info;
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
        pluginSettingsStore.delete(id);
      },
      async getSettings(id) {
        return { ...(pluginSettingsStore.get(id) ?? {}) };
      },
      async setSettings(id, patch) {
        const merged = { ...(pluginSettingsStore.get(id) ?? {}), ...patch };
        pluginSettingsStore.set(id, merged);
        return merged;
      },
      async invokeCapability(pluginId, capability, params) {
        return { echoed: { pluginId, capability, params } };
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
      loadedUrls.push(url);
      return {
        default: {
          activate(ctx) {
            lifecycleLog.push(`activate:${ctx.pluginId}`);
            ctx.ui.registerSlot("composer.status", {
              order: 10,
              mount() {},
            });
            ctx.ui.registerView("canary-view", {
              title: "Canary View",
              mount() {},
            });
            ctx.services.provide("canary.svc", { ok: true });
            ctx.theme.applyTokens({
              "--accent": "#12aa88",
              "--backdrop-blur": "12px",
            });
            ctx.events.subscribe("workspace.changed", () => {});
            ctx.onCleanup(() => lifecycleLog.push(`cleanup:${ctx.pluginId}`));
          },
          deactivate() {
            lifecycleLog.push(`deactivate:${canaryId}`);
          },
        },
      };
    },
  });

  try {
    // Round 1: init activates canary
    await engine.init();
    assert.equal(engine.isPluginActive(canaryId), true);
    assert.equal(engine.getSlotEntries("composer.status").length, 1);
    assert.equal(engine.views().length, 1);
    assert.deepEqual(engine.getService("canary.svc"), { ok: true });
    assert.ok(engine.servicesVersion() >= 1);
    assert.equal(bus.listenerCount("workspace.changed"), 1);
    assert.equal(dom.props.get("--accent"), "#12aa88");
    assert.match(loadedUrls[0], /\/@g1\/dist\/index\.mjs$/);

    // Disable: deactivate + cleanups + theme token rollback + zero dangling registrations
    const svcVerBeforeDisable = engine.servicesVersion();
    await engine.disablePlugin(canaryId);
    assert.equal(engine.isPluginActive(canaryId), false);
    assert.equal(engine.getSlotEntries("composer.status").length, 0);
    assert.equal(engine.views().length, 0);
    assert.equal(engine.getService("canary.svc"), undefined);
    assert.ok(engine.servicesVersion() > svcVerBeforeDisable);
    assert.equal(bus.listenerCount("workspace.changed"), 0);
    assert.equal(dom.props.has("--accent"), false);
    assert.equal(dom.props.has("--backdrop-blur"), false);
    assert.deepEqual(lifecycleLog, [
      `activate:${canaryId}`,
      `deactivate:${canaryId}`,
      `cleanup:${canaryId}`,
    ]);

    // Round 2: re-enable -> cache-buster increments, zero duplicates
    await engine.enablePlugin(canaryId);
    assert.equal(engine.isPluginActive(canaryId), true);
    assert.equal(engine.getSlotEntries("composer.status").length, 1);
    assert.equal(engine.views().length, 1);
    assert.equal(bus.listenerCount("workspace.changed"), 1);
    assert.match(loadedUrls[1], /\/@g2\/dist\/index\.mjs$/);
    // Relative child ESM imports must resolve to distinct URLs across reload generations
    assert.equal(
      new URL("./settings-panel.mjs", loadedUrls[0]).href,
      `agplugin://localhost/${canaryId}/@g1/dist/settings-panel.mjs`,
    );
    assert.equal(
      new URL("./settings-panel.mjs", loadedUrls[1]).href,
      `agplugin://localhost/${canaryId}/@g2/dist/settings-panel.mjs`,
    );

    // Purge cleans up everything
    await engine.purgePlugin(canaryId);
    assert.equal(engine.isPluginActive(canaryId), false);
    assert.equal(engine.plugins().length, 0);
    assert.equal(engine.getSlotEntries("composer.status").length, 0);
    assert.equal(dom.props.size, 0);
  } finally {
    await engine.deactivateAll();
    clearAllCustomThemeTokensForTest();
    dom.restore();
  }
});

test("PluginHostEngine isolates broken plugins and enforces deactivate timeout", async () => {
  const dom = installMockDocument();
  clearAllCustomThemeTokensForTest();
  const bus = createPluginEventBus();

  const broken = makeMockPluginInfo({ id: "com.test.broken-1" });
  const slow = makeMockPluginInfo({ id: "com.test.slow-2" });
  const cleanupsRan = [];

  const engine = createPluginHostEngine({
    hostVersion: "0.3.0",
    deactivateTimeoutMs: 40,
    backend: {
      async list() {
        return [broken, slow];
      },
      async installPackage() { throw new Error("unused"); },
      async devMount() { throw new Error("unused"); },
      async devUnmount() {},
      async enable(id) { return id === broken.id ? broken : slow; },
      async disable(id) {
        const base = id === broken.id ? broken : slow;
        return { ...base, status: "disabled" };
      },
      async uninstall() {},
      async purge() {},
      async getSettings() { return {}; },
      async setSettings(_id, p) { return p; },
      async invokeCapability() { return null; },
    },
    theme: {
      getMode: () => ({ resolved: "dark", motionLevel: "full" }),
      applyTokens: applyCustomThemeTokens,
      clearTokens: clearCustomThemeTokens,
      setMotionLevel,
      subscribe: subscribeThemeChanges,
    },
    events: bus,
    createContext: createPluginContext,
    async loadModule(url) {
      if (url.includes(broken.id)) {
        return {
          default: {
            activate(ctx) {
              ctx.ui.registerSlot("sidebar.section", { mount() {} });
              ctx.theme.applyTokens({ "--accent": "#ff00ff" });
              throw new Error("boom during activate");
            },
          },
        };
      }
      return {
        default: {
          activate(ctx) {
            ctx.ui.registerSlot("sidebar.section", { mount() {} });
            ctx.onCleanup(() => cleanupsRan.push(ctx.pluginId));
          },
          deactivate() {
            // Intentionally never resolves to prove timeout guard works
            return new Promise(() => {});
          },
        },
      };
    },
  });

  try {
    await engine.init();

    // Broken plugin was rolled back cleanly; slow plugin still activated
    assert.equal(engine.isPluginActive(broken.id), false);
    assert.match(engine.runtimeErrors()[broken.id] ?? "", /boom during activate/);
    assert.equal(dom.props.has("--accent"), false);

    assert.equal(engine.isPluginActive(slow.id), true);
    assert.equal(engine.getSlotEntries("sidebar.section").length, 1);
    assert.equal(engine.getSlotEntries("sidebar.section")[0].pluginId, slow.id);

    // Disabling slow plugin resolves despite hung deactivate() and runs cleanups
    const start = Date.now();
    await engine.disablePlugin(slow.id);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1000, `expected timeout < 1000ms, got ${elapsed}ms`);
    assert.deepEqual(cleanupsRan, [slow.id]);
    assert.equal(engine.getSlotEntries("sidebar.section").length, 0);
  } finally {
    await engine.deactivateAll();
    clearAllCustomThemeTokensForTest();
    dom.restore();
  }
});

// ============================================================================
// 4. Permission Reloads, Remote Install/Upgrade & SemVer Helper
// ============================================================================

test("comparePluginSemver compares versions accurately including prereleases", () => {
  assert.ok(comparePluginSemver("0.2.0", "0.1.9") > 0);
  assert.ok(comparePluginSemver("1.0.0", "1.0.0-beta.1") > 0);
  assert.ok(comparePluginSemver("1.0.0-beta.10", "1.0.0-beta.2") > 0);
  assert.equal(comparePluginSemver("v0.3.7", "0.3.7+meta"), 0);
  assert.equal(comparePluginSemver("not-semver", "0.1.0"), null);
});

test("PluginHostEngine reloads active plugin on permission changes and handles remote upgrades cleanly", async () => {
  const dom = installMockDocument();
  clearAllCustomThemeTokensForTest();
  const bus = createPluginEventBus();

  const records = new Map();
  const loadedUrls = [];
  let tokenErrorCaught = false;

  const engine = createPluginHostEngine({
    hostVersion: "0.3.7",
    backend: {
      async list() {
        return Array.from(records.values());
      },
      async installPackage() {
        throw new Error("unused");
      },
      async installRemote(req) {
        const id = req.expectedId ?? "com.test.remote-canary";
        const next = makeMockPluginInfo({
          id,
          version: req.expectedVersion ?? "1.0.0",
          source: "installed",
          trusted: Boolean(req.signature),
          permissions: ["theme.tokens", "storage.plugin"],
          grantedPermissions: req.grantedPermissions
            ? [...req.grantedPermissions]
            : ["theme.tokens", "storage.plugin"],
        });
        records.set(id, next);
        return next;
      },
      async setGrantedPermissions(id, granted) {
        const cur = records.get(id);
        const next = { ...cur, grantedPermissions: [...granted] };
        records.set(id, next);
        return next;
      },
      async devMount() {
        throw new Error("unused");
      },
      async devUnmount() {},
      async enable(id) {
        return records.get(id);
      },
      async disable(id) {
        const cur = records.get(id);
        const next = { ...cur, status: "disabled" };
        records.set(id, next);
        return next;
      },
      async uninstall() {},
      async purge() {},
      async getSettings() {
        return {};
      },
      async setSettings(_id, p) {
        return p;
      },
      async invokeCapability() {
        return null;
      },
    },
    theme: {
      getMode: () => ({ resolved: "dark", motionLevel: "full" }),
      applyTokens: applyCustomThemeTokens,
      clearTokens: clearCustomThemeTokens,
      setMotionLevel,
      subscribe: subscribeThemeChanges,
    },
    events: bus,
    createContext: createPluginContext,
    async loadModule(url) {
      loadedUrls.push(url);
      return {
        default: {
          activate(ctx) {
            try {
              ctx.theme.applyTokens({ "--accent": "#22cc88" });
            } catch {
              tokenErrorCaught = true;
            }
          },
        },
      };
    },
  });

  try {
    // 1. Remote install v1.0.0 with theme.tokens granted
    const v1 = await engine.installRemotePlugin({
      url: "https://example.com/canary-1.0.0.agplugin",
      expectedId: "com.test.remote-canary",
      expectedVersion: "1.0.0",
      signature: "signed-box",
      requireTrusted: true,
      grantedPermissions: ["theme.tokens", "storage.plugin"],
    });
    assert.equal(v1.trusted, true);
    assert.equal(v1.version, "1.0.0");
    assert.equal(dom.props.get("--accent"), "#22cc88");
    assert.match(loadedUrls[0], /\/@g1\/dist\/index\.mjs$/);

    // 2. Revoking theme.tokens reloads active plugin, rolls back CSS tokens, and blocks new applyTokens
    tokenErrorCaught = false;
    const updated = await engine.setPluginPermissions("com.test.remote-canary", ["storage.plugin"]);
    assert.deepEqual(updated.grantedPermissions, ["storage.plugin"]);
    assert.equal(tokenErrorCaught, true);
    assert.equal(dom.props.has("--accent"), false);
    assert.match(loadedUrls[1], /\/@g2\/dist\/index\.mjs$/);

    // 3. Remote upgrade to v1.1.0 with theme.tokens restored reloads cleanly under @g3/
    const v2 = await engine.installRemotePlugin({
      url: "https://example.com/canary-1.1.0.agplugin",
      expectedId: "com.test.remote-canary",
      expectedVersion: "1.1.0",
      signature: "signed-box-v2",
      requireTrusted: true,
      grantedPermissions: ["theme.tokens", "storage.plugin"],
    });
    assert.equal(v2.version, "1.1.0");
    assert.equal(dom.props.get("--accent"), "#22cc88");
    assert.match(loadedUrls[2], /\/@g3\/dist\/index\.mjs$/);
    assert.notEqual(
      new URL("./child.mjs", loadedUrls[0]).href,
      new URL("./child.mjs", loadedUrls[2]).href,
    );
  } finally {
    await engine.deactivateAll();
    clearAllCustomThemeTokensForTest();
    dom.restore();
  }
});

// ============================================================================
// 5. Rename-Scan Guard (plugin-first architecture invariant)
// ============================================================================

test("rename-scan guard: host runtime under src/ contains zero hardcoded optional plugin IDs", () => {
  const thisFile = fileURLToPath(import.meta.url);
  const srcRoot = path.resolve(path.dirname(thisFile), "..");

  // Assemble forbidden concrete plugin IDs programmatically so the scanner
  // remains self-contained while explicitly checking all forbidden names.
  const forbiddenIds = [
    "optics",
    "hello-example",
    "ssh-toolkit",
    "mobile-connection",
    "doc-compactor",
    "swarm-christmas",
    "christmas",
  ];
  const pattern = new RegExp(`\\b(${forbiddenIds.map((s) => s.replace(/-/g, "\\-")).join("|")})\\b`, "i");

  const scannedExtensions = new Set([".ts", ".tsx", ".js", ".mjs", ".css"]);
  const violations = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (path.resolve(fullPath) === path.resolve(thisFile)) continue;
      if (!scannedExtensions.has(path.extname(entry.name))) continue;

      const content = fs.readFileSync(fullPath, "utf8");
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        const m = pattern.exec(line);
        if (m) {
          violations.push(`${path.relative(srcRoot, fullPath)}:${idx + 1} matched "${m[1]}"`);
        }
      });
    }
  }

  walk(srcRoot);
  assert.deepEqual(
    violations,
    [],
    `Found hardcoded optional plugin IDs in host runtime src/:\n${violations.join("\n")}`,
  );
});

test("supports Phase 4 browser.panel slot registration, cleanup, and browser.observe read-only bridge", async () => {
  const dom = installMockDocument();
  clearAllCustomThemeTokensForTest();
  const observedCalls = [];
  const plugin = makeMockPluginInfo({
    id: "com.test.browser-observer",
    permissions: ["browser.observe"],
    grantedPermissions: ["browser.observe"],
    contributes: { slots: ["browser.panel"] },
  });

  const engine = createPluginHostEngine({
    hostVersion: "0.4.4",
    backend: {
      async list() {
        return [plugin];
      },
      async installPackage() {
        throw new Error("unused");
      },
      async devMount() {
        throw new Error("unused");
      },
      async devUnmount() {},
      async enable() {
        return { ...plugin, status: "enabled" };
      },
      async disable() {
        return { ...plugin, status: "disabled" };
      },
      async uninstall() {},
      async purge() {},
      async getSettings() {
        return {};
      },
      async setSettings(_id, patch) {
        return patch;
      },
      async invokeCapability(pluginId, capability, params) {
        observedCalls.push({ pluginId, capability, params });
        if (capability === "browser.observe") {
          return {
            available: false,
            running: false,
            tabs: [],
            recentConsoleErrors: [],
            updatedAtMs: 0,
          };
        }
        throw new Error(`Unsupported capability ${capability}`);
      },
    },
    theme: {
      getMode: () => ({ resolved: resolvedTheme(), motionLevel: motionLevel() }),
      applyTokens: applyCustomThemeTokens,
      clearTokens: clearCustomThemeTokens,
      setMotionLevel,
      subscribe: subscribeThemeChanges,
    },
    events: createPluginEventBus(),
    createContext: createPluginContext,
    loadModule: async () => ({
      default: {
        async activate(ctx) {
          ctx.ui.registerSlot("browser.panel", {
            order: 10,
            mount() {},
          });
          const snap = await ctx.bridge.call("browser.observe", {});
          assert.equal(snap.available, false);
        },
      },
    }),
  });

  try {
    await engine.init();
    assert.equal(engine.getSlotEntries("browser.panel").length, 1);
    assert.equal(engine.getSlotEntries("browser.panel")[0].pluginId, "com.test.browser-observer");
    assert.equal(observedCalls.length, 1);
    assert.equal(observedCalls[0].capability, "browser.observe");

    // Disable cleanly removes browser.panel slot with zero residual entries
    await engine.disablePlugin("com.test.browser-observer");
    assert.equal(engine.getSlotEntries("browser.panel").length, 0);
  } finally {
    await engine.deactivateAll();
    clearAllCustomThemeTokensForTest();
    dom.restore();
  }
});
