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
  PluginPackagePreview,
  PluginRegistryFetchResult,
  RemotePluginInstallRequest,
} from "./types";

const tauriPluginBackend: PluginBackendBridge = {
  list() {
    return invoke<InstalledPluginInfo[]>("plugin_list");
  },
  inspectPackage(packagePath: string) {
    return invoke<PluginPackagePreview>("plugin_inspect_package", { packagePath });
  },
  installPackage(packagePath: string, grantedPermissions?: readonly string[]) {
    return invoke<InstalledPluginInfo>("plugin_install_package", {
      packagePath,
      grantedPermissions: grantedPermissions ? [...grantedPermissions] : null,
    });
  },
  setGrantedPermissions(pluginId: string, grantedPermissions: readonly string[]) {
    return invoke<InstalledPluginInfo>("plugin_set_granted_permissions", {
      pluginId,
      grantedPermissions: [...grantedPermissions],
    });
  },
  getRegistryUrl() {
    return invoke<string>("plugin_get_registry_url");
  },
  setRegistryUrl(registryUrl: string | null) {
    return invoke<string>("plugin_set_registry_url", { registryUrl });
  },
  fetchRegistry(registryUrl?: string | null) {
    return invoke<PluginRegistryFetchResult>("plugin_fetch_registry", {
      registryUrl: registryUrl ?? null,
    });
  },
  installRemote(request: RemotePluginInstallRequest) {
    return invoke<InstalledPluginInfo>("plugin_install_remote", { request });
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
