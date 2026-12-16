import { invoke } from "@tauri-apps/api/core";
import { version as hostVersion } from "../../package.json";
import {
  applyCustomThemeTokens,
  clearCustomThemeTokens,
  motionLevel,
  resolvedTheme,
  setMotionLevel,
  subscribeThemeChanges,
} from "../theme";
import { createPluginContext } from "./context";
import { createPluginHostEngine, type PluginHostEngine } from "./core";
import { pluginEventBus } from "./events";
import type {
  InstalledPluginInfo,
  LoadedPluginModuleLike,
  PluginBackendBridge,
  PluginNoticeLevel,
} from "./types";

const tauriPluginBackend: PluginBackendBridge = {
  list() {
    return invoke<InstalledPluginInfo[]>("plugin_list");
  },
  installPackage(packagePath: string) {
    return invoke<InstalledPluginInfo>("plugin_install_package", { packagePath });
  },
  devMount(dirPath: string) {
    return invoke<InstalledPluginInfo>("plugin_dev_mount", { dirPath });
  },
  devUnmount(pluginId: string) {
    return invoke<void>("plugin_dev_unmount", { pluginId });
  },
  enable(pluginId: string) {
    return invoke<InstalledPluginInfo>("plugin_enable", { pluginId });
  },
  disable(pluginId: string) {
    return invoke<InstalledPluginInfo>("plugin_disable", { pluginId });
  },
  uninstall(pluginId: string) {
    return invoke<void>("plugin_uninstall", { pluginId });
  },
  purge(pluginId: string) {
    return invoke<void>("plugin_purge", { pluginId });
  },
  getSettings(pluginId: string) {
    return invoke<Record<string, unknown>>("plugin_get_settings", { pluginId });
  },
  setSettings(pluginId: string, patch: Record<string, unknown>) {
    return invoke<Record<string, unknown>>("plugin_set_settings", { pluginId, patch });
  },
  invokeCapability(pluginId: string, capability: string, params: Record<string, unknown>) {
    return invoke<unknown>("plugin_invoke_capability", { pluginId, capability, params });
  },
};

export const pluginHost: PluginHostEngine = createPluginHostEngine({
  hostVersion,
  backend: tauriPluginBackend,
  theme: {
    getMode: () => ({
      resolved: resolvedTheme(),
      motionLevel: motionLevel(),
    }),
    applyTokens: applyCustomThemeTokens,
    clearTokens: clearCustomThemeTokens,
    setMotionLevel,
    subscribe: subscribeThemeChanges,
  },
  events: pluginEventBus,
  createContext: createPluginContext,
  loadModule: (url: string) =>
    import(/* @vite-ignore */ url) as Promise<LoadedPluginModuleLike>,
});

export function setPluginNoticeHandler(
  handler: ((message: string, level: PluginNoticeLevel) => void) | null,
): void {
  pluginHost.setNoticeHandler(handler);
}

export function setPluginViewOpenHandler(handler: ((viewKey: string) => void) | null): void {
  pluginHost.setOpenViewHandler(handler);
}
