// AntiCode Theme & Wallpaper Plugin (Plugin API 4)
// 4 curated light/dark themes + custom HD wallpaper engine with auto palette extraction.
// Zero external runtime dependencies — loads directly via agplugin:// as standard browser ESM.

import {
  DEFAULT_SETTINGS,
  buildThemeTokens,
  getPresetById,
  normalizeSettings,
} from "./presets.mjs";
import {
  CUSTOM_WALLPAPER_KEY,
  WALLPAPER_STYLE_ID,
  prepareCustomWallpaperPayload,
  renderWallpaper,
} from "./wallpaper.mjs";
import { PANEL_STYLE_ID, mountSettingsPanel } from "./settings-panel.mjs";

function disposeHandle(handle) {
  if (!handle) return;
  if (typeof handle === "function") {
    handle();
  } else if (typeof handle.dispose === "function") {
    handle.dispose();
  }
}

function unwrapStorageValue(res) {
  if (res && typeof res === "object" && !Array.isArray(res) && "value" in res) {
    return res.value;
  }
  return res ?? null;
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

  // 1. Dispose active custom theme tokens so stock appearance restores immediately
  disposeHandle(rt.tokenHandle);
  rt.tokenHandle = null;

  // 2. Run all registered cleanups (slot registrations, listeners, panel teardowns)
  for (const fn of rt.cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // Best-effort cleanup during deactivation.
    }
  }

  // 3. Tear down mounted panels, clear wallpaper containers & injected styles
  for (const teardown of [...rt.panelTeardowns]) {
    try {
      teardown();
    } catch {
      // Ignore teardown errors during deactivation.
    }
  }
  rt.panelTeardowns.clear();
  for (const container of rt.wallpaperContainers) {
    container.textContent = "";
  }
  rt.wallpaperContainers.clear();
  rt.panelUpdaters.clear();

  for (const doc of rt.touchedDocs) {
    removeStyleById(doc, WALLPAPER_STYLE_ID);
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
    hostMotionLevel: initialMode.motionLevel === "reduced" ? "reduced" : "full",
    customWallpaper: null,
    tokenHandle: null,
    wallpaperContainers: new Set(),
    panelUpdaters: new Set(),
    panelTeardowns: new Set(),
    touchedDocs: new Set(),
    cleanups: [],
  };
  activeRuntime = rt;

  const getEffectiveMotion = () =>
    rt.settings.motionLevel === "reduced" || rt.hostMotionLevel === "reduced"
      ? "reduced"
      : "full";

  const applyTokensNow = () => {
    if (rt.disposed) return;
    const tokens = buildThemeTokens(rt.settings, rt.resolvedTheme, rt.customWallpaper);

    // Always dispose previous token handle before applying new tokens to avoid race/leak.
    disposeHandle(rt.tokenHandle);
    rt.tokenHandle = null;

    if (tokens && ctx.theme?.applyTokens) {
      rt.tokenHandle = ctx.theme.applyTokens(tokens);
    }
  };

  const renderAllWallpapers = () => {
    if (rt.disposed) return;
    const motionLevel = getEffectiveMotion();
    for (const container of rt.wallpaperContainers) {
      if (container.ownerDocument) rt.touchedDocs.add(container.ownerDocument);
      renderWallpaper(container, {
        settings: rt.settings,
        resolvedTheme: rt.resolvedTheme,
        motionLevel,
        customWallpaper: rt.customWallpaper,
      });
    }
  };

  const updateAllPanels = () => {
    if (rt.disposed) return;
    for (const update of rt.panelUpdaters) {
      try {
        update();
      } catch {
        // Isolate individual panel update failure.
      }
    }
  };

  const syncAll = () => {
    applyTokensNow();
    renderAllWallpapers();
    updateAllPanels();
  };

  const applySettings = (raw, { syncHostMotion = true } = {}) => {
    rt.settings = normalizeSettings(raw);
    if (syncHostMotion && ctx.theme?.setMotionLevel && rt.settings.motionLevel !== rt.hostMotionLevel) {
      rt.hostMotionLevel = rt.settings.motionLevel;
      ctx.theme.setMotionLevel(rt.settings.motionLevel);
    }
    syncAll();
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

  const selectPreset = async (presetId) => {
    const preset = getPresetById(presetId);
    const patch = {
      preset: preset.id,
      surfaceOpacity: preset.recommended.surfaceOpacity,
      backdropBlur: preset.recommended.backdropBlur,
    };
    if (preset.id === "custom" && rt.customWallpaper?.dataUrl) {
      patch.wallpaper = "custom";
    }
    return updateSettings(patch);
  };

  const loadCustomWallpaper = async () => {
    if (!ctx.bridge?.call) return null;
    try {
      const res = await ctx.bridge.call("storage.plugin", {
        op: "get",
        key: CUSTOM_WALLPAPER_KEY,
      });
      if (rt.disposed) return null;
      const val = unwrapStorageValue(res);
      if (val && typeof val === "object" && typeof val.dataUrl === "string") {
        rt.customWallpaper = val;
        // Re-apply tokens too in case `preset === "custom"` depends on extracted swatches!
        syncAll();
        return val;
      }
    } catch {
      // Ignore storage read failures on startup.
    }
    return null;
  };

  const uploadCustomWallpaper = async (fileOrPayload) => {
    const payload = await prepareCustomWallpaperPayload(fileOrPayload);
    await ctx.bridge.call("storage.plugin", {
      op: "set",
      key: CUSTOM_WALLPAPER_KEY,
      value: payload,
    });
    if (rt.disposed) return payload;
    rt.customWallpaper = payload;
    const customPreset = getPresetById("custom");
    await updateSettings({
      preset: "custom",
      wallpaper: "custom",
      wallpaperSwatch: 0,
      wallpaperFit: "auto",
      wallpaperPosY: 50,
      wallpaperOpacity: Math.max(78, rt.settings.wallpaperOpacity || 78),
      surfaceOpacity: customPreset.recommended.surfaceOpacity,
      backdropBlur: customPreset.recommended.backdropBlur,
    });
    ctx.ui?.showNotice?.("自定义壁纸已应用并自动提取配色", "info");
    return payload;
  };

  const clearCustomWallpaper = async () => {
    await ctx.bridge.call("storage.plugin", {
      op: "delete",
      key: CUSTOM_WALLPAPER_KEY,
    });
    if (rt.disposed) return;
    rt.customWallpaper = null;
    const patch = {};
    if (rt.settings.wallpaper === "custom") patch.wallpaper = "none";
    if (rt.settings.preset === "custom") {
      patch.preset = "default";
      patch.surfaceOpacity = DEFAULT_SETTINGS.surfaceOpacity;
      patch.backdropBlur = DEFAULT_SETTINGS.backdropBlur;
    }
    if (Object.keys(patch).length > 0) {
      await updateSettings(patch);
    } else {
      syncAll();
    }
    ctx.ui?.showNotice?.("已清除自定义壁纸", "info");
  };

  const resetDefaults = async () => {
    await updateSettings({ ...DEFAULT_SETTINGS });
    ctx.ui?.showNotice?.("已恢复默认外观设置", "info");
  };

  const controller = {
    getState: () => ({
      settings: { ...rt.settings },
      resolvedTheme: rt.resolvedTheme,
      motionLevel: getEffectiveMotion(),
      customWallpaper: rt.customWallpaper,
    }),
    updateSettings,
    selectPreset,
    uploadCustomWallpaper,
    clearCustomWallpaper,
    resetDefaults,
  };

  // Subscribe to host theme / motion changes
  const themeSub = ctx.theme?.onChange?.((nextMode) => {
    if (rt.disposed || !nextMode) return;
    const nextResolved = nextMode.resolved === "light" ? "light" : "dark";
    const nextMotion = nextMode.motionLevel === "reduced" ? "reduced" : "full";
    rt.resolvedTheme = nextResolved;
    rt.hostMotionLevel = nextMotion;
    syncAll();
  });
  rt.cleanups.push(() => disposeHandle(themeSub));

  // Subscribe to settings changes from host
  const settingsSub = ctx.settings?.onChange?.((nextSettings) => {
    if (rt.disposed) return;
    applySettings(nextSettings);
  });
  rt.cleanups.push(() => disposeHandle(settingsSub));

  // Register "wallpaper" slot
  const wpSlotHandle = ctx.ui.registerSlot("wallpaper", {
    order: 10,
    mount(container, slotCtx) {
      if (container.ownerDocument) rt.touchedDocs.add(container.ownerDocument);
      rt.wallpaperContainers.add(container);
      renderWallpaper(container, {
        settings: rt.settings,
        resolvedTheme: rt.resolvedTheme,
        motionLevel: getEffectiveMotion(),
        customWallpaper: rt.customWallpaper,
      });

      const teardown = () => {
        rt.wallpaperContainers.delete(container);
        container.textContent = "";
      };
      slotCtx?.onCleanup?.(teardown);
      return teardown;
    },
  });
  rt.cleanups.push(() => disposeHandle(wpSlotHandle));

  // Register "settings.panel" slot
  const panelSlotHandle = ctx.ui.registerSlot("settings.panel", {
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
  rt.cleanups.push(() => disposeHandle(panelSlotHandle));

  ctx.onCleanup?.(() => cleanupRuntime());

  try {
    const initialSettings = await Promise.resolve(ctx.settings?.getAll?.());
    if (!rt.disposed) {
      applySettings(initialSettings);
    }
  } catch {
    if (!rt.disposed) applySettings(DEFAULT_SETTINGS);
  }

  await loadCustomWallpaper();
}

export function deactivate() {
  cleanupRuntime();
}

export default {
  activate,
  deactivate,
};
