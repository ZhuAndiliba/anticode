import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import helloPlugin from "../dist/index.mjs";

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

  click() {
    for (const fn of this.listeners.get("click") ?? []) {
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
      return doc.head.children.find((el) => el.id === id) ?? null;
    },
  };
  doc.head = new MiniElement("head", doc);
  return doc;
}

function createMockContext(initialSettings = {}) {
  let settings = { ...initialSettings };
  const settingsListeners = new Set();
  const slots = new Map();
  const views = new Map();
  const openedViews = [];
  const notices = [];
  const kv = new Map();
  const cleanups = [];
  const hosts = [
    { alias: "local", label: "Local", kind: "local" },
    { alias: "prod-a", label: "Prod A", kind: "ssh", hostname: "10.0.0.12", port: 22 },
  ];

  const ctx = Object.freeze({
    apiVersion: 4,
    pluginId: "com.antigravity.hello-example",
    hostVersion: "0.3.0",
    assetUrl: (relPath) => `agplugin://com.antigravity.hello-example/${relPath}`,
    ui: Object.freeze({
      registerSlot(slotId, renderer) {
        slots.set(slotId, renderer);
        return { dispose: () => slots.delete(slotId) };
      },
      registerView(viewId, renderer) {
        views.set(viewId, renderer);
        return { dispose: () => views.delete(viewId) };
      },
      openView(viewId) {
        openedViews.push(viewId);
      },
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
    bridge: Object.freeze({
      async call(capability, params = {}) {
        if (capability === "hosts.list") {
          return hosts;
        }
        if (capability === "storage.plugin") {
          if (params.op === "get") return { value: kv.get(params.key) ?? null };
          if (params.op === "set") {
            kv.set(params.key, params.value);
            return { ok: true };
          }
          if (params.op === "delete") {
            kv.delete(params.key);
            return { ok: true };
          }
          if (params.op === "list") return { keys: [...kv.keys()] };
        }
        throw new Error(`Unsupported capability: ${capability}`);
      },
    }),
    onCleanup(fn) {
      cleanups.push(fn);
    },
  });

  return { ctx, slots, views, openedViews, notices, kv, cleanups };
}

test("hello-plugin manifest matches Plugin API 4 contract", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"),
  );
  assert.equal(manifest.apiVersion, 4);
  assert.equal(manifest.id, "com.antigravity.hello-example");
  assert.equal(manifest.entry.frontend, "dist/index.mjs");
  assert.deepEqual(manifest.permissions, ["storage.plugin", "hosts.list"]);
  assert.deepEqual(manifest.contributes.slots, ["composer.status"]);
  assert.equal(manifest.contributes.settingsSchema.properties.simulateCrash.default, false);
  assert.equal(manifest.contributes.settingsSchema.properties.greeting.type, "string");
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.entry.frontend)));
});

test("hello-plugin renders composer pill, opens view, persists counter, and cleans up", async () => {
  const { ctx, slots, views, openedViews, kv } = createMockContext({
    greeting: "Hi Tester",
    simulateCrash: false,
  });
  const doc = createMiniDocument();
  const slotContainer = doc.createElement("div");
  const viewContainer = doc.createElement("div");

  await helloPlugin.activate(ctx);
  assert.ok(slots.has("composer.status"));
  assert.ok(views.has("hello-view"));

  const slotCleanups = [];
  slots.get("composer.status").mount(slotContainer, {
    pluginId: ctx.pluginId,
    onCleanup: (fn) => slotCleanups.push(fn),
  });
  const viewCleanups = [];
  views.get("hello-view").mount(viewContainer, {
    pluginId: ctx.pluginId,
    onCleanup: (fn) => viewCleanups.push(fn),
  });

  // Flush microtasks for async hosts.list / storage.plugin calls
  await new Promise((r) => setTimeout(r, 10));

  const pill = slotContainer.children[0];
  assert.ok(pill);
  assert.match(pill.textContent, /Hi Tester/);
  assert.match(pill.textContent, /2 hosts/);

  pill.click();
  assert.deepEqual(openedViews, ["hello-view"]);

  const incBtn = viewContainer.queryAll(
    (el) => el.tagName === "BUTTON" && el.textContent === "+1",
  )[0];
  assert.ok(incBtn);
  incBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(kv.get("hello_counter"), 1);

  for (const fn of [...slotCleanups, ...viewCleanups]) fn();
  helloPlugin.deactivate();

  assert.equal(slotContainer.children.length, 0);
  assert.equal(viewContainer.children.length, 0);
  assert.equal(slots.size, 0);
  assert.equal(views.size, 0);
});

test("hello-plugin simulateCrash throws exact ErrorBoundary verification error", async () => {
  const { ctx, slots } = createMockContext({
    greeting: "Crash Test",
    simulateCrash: true,
  });
  const doc = createMiniDocument();
  const slotContainer = doc.createElement("div");

  await helloPlugin.activate(ctx);
  assert.throws(
    () =>
      slots.get("composer.status").mount(slotContainer, {
        pluginId: ctx.pluginId,
        onCleanup: () => {},
      }),
    /Simulated plugin crash for ErrorBoundary verification/,
  );

  helloPlugin.deactivate();
});
