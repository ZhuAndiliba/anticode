// Christmas Swarm Skin Plugin (Plugin API 4)
// Provides a declarative `swarm.skin` service for the Swarm Board and 3D Swarm Scene.
// Zero external runtime dependencies — loads directly via agplugin:// as standard browser ESM.

import {
  DEFAULT_SETTINGS,
  buildChristmasSwarmSkin,
  normalizeSettings,
} from "./skin.mjs";
import { PANEL_STYLE_ID, mountSettingsPanel } from "./settings-panel.mjs";

const SWARM_SKIN_SERVICE_NAME = "swarm.skin";

function disposeHandle(handle) {
  if (!handle) return;
  if (typeof handle === "function") {
    handle();
  } else if (typeof handle.dispose === "function") {
    handle.dispose();
  }
}

function removeStyleById(doc, id) {
  const el = doc?.getElementById?.(id);
  if (el && el.parentNode) {
    el.parentNode.removeChild(el);
  }
}

let activeRuntime = null;

function cleanupRuntime() {
  if (!activeRuntime) return;
  const rt = activeRuntime;
  activeRuntime = null;
  rt.disposed = true;

  rt.skinSubscribers.clear();

  for (const fn of rt.cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // Best-effort cleanup during deactivation.
    }
  }

  for (const teardown of [...rt.panelTeardowns]) {
    try {
      teardown();
    } catch {
      // Ignore teardown errors during deactivation.
    }
  }
  rt.panelTeardowns.clear();
  rt.panelUpdaters.clear();

  for (const doc of rt.touchedDocs) {
    removeStyleById(doc, PANEL_STYLE_ID);
  }
  rt.touchedDocs.clear();
}

export async function activate(ctx) {
  cleanupRuntime();

  const initialMode = ctx.theme?.getMode?.() || { resolved: "dark", motionLevel: "full" };

  const rt = {
    ctx,
    disposed: false,
    settings: { ...DEFAULT_SETTINGS },
    resolvedTheme: initialMode.resolved === "light" ? "light" : "dark",
    skinSubscribers: new Set(),
    panelUpdaters: new Set(),
    panelTeardowns: new Set(),
    touchedDocs: new Set(),
    cleanups: [],
  };
  activeRuntime = rt;

  const notifyAll = () => {
    if (rt.disposed) return;
    for (const cb of Array.from(rt.skinSubscribers)) {
      try {
        cb();
      } catch {
        // Isolate subscriber errors.
      }
    }
    for (const update of Array.from(rt.panelUpdaters)) {
      try {
        update();
      } catch {
        // Isolate panel updater errors.
      }
    }
  };

  const applySettings = (raw) => {
    rt.settings = normalizeSettings(raw);
    notifyAll();
  };

  const updateSettings = async (patch) => {
    if (rt.disposed) return rt.settings;
    const merged = normalizeSettings({ ...rt.settings, ...patch });
    applySettings(merged);
    if (ctx.settings?.set) {
      const saved = await Promise.resolve(ctx.settings.set(patch));
      if (!rt.disposed && saved && typeof saved === "object") {
        applySettings(saved);
      }
    }
    return rt.settings;
  };

  const resetDefaults = async () => {
    await updateSettings({ ...DEFAULT_SETTINGS });
    ctx.ui?.showNotice?.("已恢复蜂巢圣诞皮肤默认设置", "info");
  };

  const provider = Object.freeze({
    getSkin() {
      if (rt.disposed) return null;
      return buildChristmasSwarmSkin(rt.settings, rt.resolvedTheme);
    },
    subscribe(cb) {
      if (typeof cb !== "function") return () => {};
      rt.skinSubscribers.add(cb);
      return () => {
        rt.skinSubscribers.delete(cb);
      };
    },
  });

  const controller = {
    getState: () => ({
      settings: { ...rt.settings },
      resolvedTheme: rt.resolvedTheme,
    }),
    updateSettings,
    resetDefaults,
  };

  // Provide the generic `swarm.skin` service consumed by SwarmBoard & SwarmScene
  const serviceHandle = ctx.services?.provide?.(SWARM_SKIN_SERVICE_NAME, provider);
  rt.cleanups.push(() => disposeHandle(serviceHandle));

  // Follow host light/dark mode for outer panel token contrast
  const themeSub = ctx.theme?.onChange?.((nextMode) => {
    if (rt.disposed || !nextMode) return;
    const nextResolved = nextMode.resolved === "light" ? "light" : "dark";
    if (nextResolved !== rt.resolvedTheme) {
      rt.resolvedTheme = nextResolved;
      notifyAll();
    }
  });
  rt.cleanups.push(() => disposeHandle(themeSub));

  // Follow external settings edits (e.g. schema form or reload)
  const settingsSub = ctx.settings?.onChange?.((nextSettings) => {
    if (rt.disposed) return;
    applySettings(nextSettings);
  });
  rt.cleanups.push(() => disposeHandle(settingsSub));

  // Register custom settings panel inside Plugin Manager
  const panelHandle = ctx.ui?.registerSlot?.("settings.panel", {
    order: 10,
    mount(container, slotCtx) {
      if (container.ownerDocument) rt.touchedDocs.add(container.ownerDocument);
      const { update, teardown } = mountSettingsPanel(container, controller);
      rt.panelUpdaters.add(update);

      const fullTeardown = () => {
        rt.panelUpdaters.delete(update);
        rt.panelTeardowns.delete(fullTeardown);
        teardown();
      };
      rt.panelTeardowns.add(fullTeardown);
      slotCtx?.onCleanup?.(fullTeardown);
      return fullTeardown;
    },
  });
  rt.cleanups.push(() => disposeHandle(panelHandle));

  ctx.onCleanup?.(() => cleanupRuntime());

  try {
    const initialSettings = await Promise.resolve(ctx.settings?.getAll?.());
    if (!rt.disposed) {
      applySettings(initialSettings);
    }
  } catch {
    if (!rt.disposed) applySettings(DEFAULT_SETTINGS);
  }
}

export function deactivate() {
  cleanupRuntime();
}

export default {
  activate,
  deactivate,
};
