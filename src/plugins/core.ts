import { createSignal, type Accessor } from "solid-js";
import type {
  InstalledPluginInfo,
  LoadedPluginModuleLike,
  PluginHostEngineDeps,
  PluginModule,
  PluginNoticeLevel,
  PluginPackagePreview,
  PluginRegistryFetchResult,
  PluginSlotId,
  PluginSlotRenderer,
  PluginViewRenderer,
  RegisteredSlotEntry,
  RegisteredViewEntry,
  RemotePluginInstallRequest,
} from "./types";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_IDENT_RE = /^(0|[1-9]\d*)$/;

/**
 * Compares two SemVer 2.0.0 strings. Returns <0, 0, >0, or `null` if either is invalid.
 */
export function comparePluginSemver(a: string, b: string): number | null {
  const ma = SEMVER_RE.exec(a.trim().replace(/^v/i, ""));
  const mb = SEMVER_RE.exec(b.trim().replace(/^v/i, ""));
  if (!ma || !mb) return null;

  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }

  const preA = ma[4] ? ma[4].split(".") : [];
  const preB = mb[4] ? mb[4].split(".") : [];
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;

  const len = Math.max(preA.length, preB.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= preA.length) return -1;
    if (i >= preB.length) return 1;
    const ai = preA[i];
    const bi = preB[i];
    if (ai === bi) continue;
    const aNum = NUMERIC_IDENT_RE.test(ai);
    const bNum = NUMERIC_IDENT_RE.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

interface ActiveInstance {
  readonly pluginId: string;
  readonly generation: number;
  readonly cleanups: Array<() => void>;
  readonly deactivate?: () => void | Promise<void>;
  disposed: boolean;
}

interface ProvidedServiceRecord {
  readonly pluginId: string;
  readonly impl: unknown;
}

export interface PluginHostEngine {
  readonly plugins: Accessor<InstalledPluginInfo[]>;
  readonly loading: Accessor<boolean>;
  readonly runtimeErrors: Accessor<Record<string, string>>;
  readonly slotsVersion: Accessor<number>;
  readonly servicesVersion: Accessor<number>;
  readonly views: Accessor<RegisteredViewEntry[]>;
  readonly activeViewKey: Accessor<string | null>;

  getSlotEntries(slotId: PluginSlotId, pluginId?: string): RegisteredSlotEntry[];
  getService<T = unknown>(name: string): T | undefined;
  getViewEntry(viewKeyOrId: string | null): RegisteredViewEntry | null;
  getViewsForPlugin(pluginId: string): RegisteredViewEntry[];
  isPluginActive(pluginId: string): boolean;

  setNoticeHandler(handler: ((message: string, level: PluginNoticeLevel) => void) | null): void;
  setOpenViewHandler(handler: ((viewKey: string) => void) | null): void;

  init(): Promise<void>;
  refresh(): Promise<InstalledPluginInfo[]>;
  enablePlugin(pluginId: string): Promise<InstalledPluginInfo>;
  disablePlugin(pluginId: string): Promise<InstalledPluginInfo>;
  reloadPlugin(pluginId: string): Promise<InstalledPluginInfo | null>;
  mountDevPlugin(dirPath: string): Promise<InstalledPluginInfo>;
  unmountDevPlugin(pluginId: string): Promise<void>;
  inspectPackage(packagePath: string): Promise<PluginPackagePreview>;
  installPackage(
    packagePath: string,
    grantedPermissions?: readonly string[],
  ): Promise<InstalledPluginInfo>;
  installRemotePlugin(request: RemotePluginInstallRequest): Promise<InstalledPluginInfo>;
  setPluginPermissions(
    pluginId: string,
    grantedPermissions: readonly string[],
  ): Promise<InstalledPluginInfo>;
  getRegistryUrl(): Promise<string>;
  setRegistryUrl(registryUrl: string | null): Promise<string>;
  fetchRegistry(registryUrl?: string | null): Promise<PluginRegistryFetchResult>;
  uninstallPlugin(pluginId: string): Promise<void>;
  purgePlugin(pluginId: string): Promise<void>;

  getPluginSettings(pluginId: string): Promise<Record<string, unknown>>;
  setPluginSettings(pluginId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>>;

  openPluginView(viewKeyOrId: string): boolean;
  closePluginView(): void;
  deactivateAll(): Promise<void>;
}

const DEFAULT_DEACTIVATE_TIMEOUT_MS = 3000;

function extractPluginEntry(mod: LoadedPluginModuleLike): PluginModule {
  const candidate = mod?.default && typeof mod.default === "object" ? mod.default : mod;
  if (!candidate || typeof candidate.activate !== "function") {
    throw new Error("Plugin entry module must export default { activate(ctx) } or named activate(ctx)");
  }
  return {
    activate: candidate.activate,
    deactivate: typeof candidate.deactivate === "function" ? candidate.deactivate : undefined,
  };
}

function buildModuleUrl(baseUrl: string, entryFrontend: string, generation: number): string {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const cleanEntry = entryFrontend.replace(/^\/+/, "");
  // Place the reload generation in a virtual path prefix (`@g<n>/`) rather than a query string
  // so relative ESM imports (`./settings-panel.mjs`, `./presets.mjs`, etc.) inherit the new
  // namespace and bypass the WebView/browser ES module map cache on hot reload / upgrade.
  const url = new URL(`@g${generation}/${cleanEntry}`, normalizedBase);
  return url.toString();
}

async function runWithTimeout(
  fn: () => void | Promise<void>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createPluginHostEngine(deps: PluginHostEngineDeps): PluginHostEngine {
  const deactivateTimeoutMs = deps.deactivateTimeoutMs ?? DEFAULT_DEACTIVATE_TIMEOUT_MS;

  const [plugins, setPlugins] = createSignal<InstalledPluginInfo[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [runtimeErrors, setRuntimeErrors] = createSignal<Record<string, string>>({});
  const [slots, setSlots] = createSignal<RegisteredSlotEntry[]>([]);
  const [slotsVersion, setSlotsVersion] = createSignal(0);
  const [servicesVersion, setServicesVersion] = createSignal(0);
  const [views, setViews] = createSignal<RegisteredViewEntry[]>([]);
  const [activeViewKey, setActiveViewKey] = createSignal<string | null>(null);

  const activeInstances = new Map<string, ActiveInstance>();
  const generations = new Map<string, number>();
  const services = new Map<string, ProvidedServiceRecord>();
  const settingsListeners = new Map<string, Set<(settings: Record<string, unknown>) => void>>();

  let slotSeq = 0;
  let noticeHandler: ((message: string, level: PluginNoticeLevel) => void) | null = deps.onNotice ?? null;
  let openViewHandler: ((viewKey: string) => void) | null = deps.onOpenView ?? null;

  const setPluginError = (pluginId: string, message: string | null) => {
    setRuntimeErrors((prev) => {
      const next = { ...prev };
      if (message) {
        next[pluginId] = message;
      } else {
        delete next[pluginId];
      }
      return next;
    });
  };

  const emitNotice = (message: string, level: PluginNoticeLevel) => {
    try {
      noticeHandler?.(message, level);
    } catch (error) {
      console.error("[plugin-host] notice handler failed:", error);
    }
  };

  const notifySettingsChange = (pluginId: string, nextSettings: Record<string, unknown>) => {
    const set = settingsListeners.get(pluginId);
    if (!set || set.size === 0) return;
    const snapshot = { ...nextSettings };
    for (const cb of Array.from(set)) {
      try {
        cb(snapshot);
      } catch (error) {
        console.error(`[plugin-host] settings.onChange error in "${pluginId}":`, error);
      }
    }
  };

  const removePluginRegistrations = (pluginId: string) => {
    setSlots((prev) => prev.filter((item) => item.pluginId !== pluginId));
    setSlotsVersion((v) => v + 1);

    setViews((prev) => prev.filter((item) => item.pluginId !== pluginId));
    const currentView = activeViewKey();
    if (currentView && currentView.startsWith(`${pluginId}:`)) {
      setActiveViewKey(null);
    }

    let removedService = false;
    for (const [serviceName, record] of Array.from(services.entries())) {
      if (record.pluginId === pluginId) {
        services.delete(serviceName);
        removedService = true;
      }
    }
    if (removedService) {
      setServicesVersion((v) => v + 1);
    }

    settingsListeners.delete(pluginId);
    deps.theme.clearTokens(pluginId);
  };

  const runCleanups = (cleanups: Array<() => void>, pluginId: string) => {
    // Run in reverse registration order (LIFO).
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        cleanups[i]();
      } catch (error) {
        console.error(`[plugin-host] cleanup error in "${pluginId}":`, error);
      }
    }
    cleanups.length = 0;
  };

  const deactivatePlugin = async (pluginId: string): Promise<void> => {
    const instance = activeInstances.get(pluginId);
    if (instance) {
      activeInstances.delete(pluginId);
      instance.disposed = true;
      if (instance.deactivate) {
        try {
          await runWithTimeout(
            instance.deactivate,
            deactivateTimeoutMs,
            `Plugin "${pluginId}" deactivate()`,
          );
        } catch (error) {
          console.error(`[plugin-host] deactivate failed for "${pluginId}":`, error);
        }
      }
      runCleanups(instance.cleanups, pluginId);
    }
    // Always ensure registrations, services, listeners, and theme tokens are purged.
    removePluginRegistrations(pluginId);
  };

  const activatePlugin = async (info: InstalledPluginInfo): Promise<void> => {
    if (info.status !== "enabled" || info.manifestError) {
      await deactivatePlugin(info.id);
      return;
    }

    // Ensure no stale registrations exist before re-activating.
    await deactivatePlugin(info.id);
    setPluginError(info.id, null);

    const nextGen = (generations.get(info.id) ?? 0) + 1;
    generations.set(info.id, nextGen);

    const cleanups: Array<() => void> = [];
    const instance: ActiveInstance = {
      pluginId: info.id,
      generation: nextGen,
      cleanups,
      disposed: false,
    };

    try {
      const moduleUrl = buildModuleUrl(info.baseUrl, info.entryFrontend, nextGen);
      const rawMod = await deps.loadModule(moduleUrl);
      const entry = extractPluginEntry(rawMod);

      const finalInstance: ActiveInstance = {
        ...instance,
        deactivate: entry.deactivate,
      };
      activeInstances.set(info.id, finalInstance);

      const ctx = deps.createContext({
        info,
        hostVersion: deps.hostVersion,
        registerSlot(pluginId, slotId, renderer: PluginSlotRenderer) {
          const seq = ++slotSeq;
          const key = `${pluginId}:${slotId}:${seq}`;
          const entryObj: RegisteredSlotEntry = {
            key,
            pluginId,
            slotId,
            order: typeof renderer.order === "number" && Number.isFinite(renderer.order) ? renderer.order : 0,
            seq,
            renderer,
          };
          setSlots((prev) => [...prev, entryObj]);
          setSlotsVersion((v) => v + 1);
          return () => {
            setSlots((prev) => prev.filter((item) => item.key !== key));
            setSlotsVersion((v) => v + 1);
          };
        },
        registerView(pluginId, viewId, renderer: PluginViewRenderer) {
          const key = `${pluginId}:${viewId}`;
          const entryObj: RegisteredViewEntry = {
            key,
            pluginId,
            viewId,
            title: renderer.title || viewId,
            icon: renderer.icon,
            renderer,
          };
          setViews((prev) => [...prev.filter((item) => item.key !== key), entryObj]);
          return () => {
            setViews((prev) => prev.filter((item) => item.key !== key));
            if (activeViewKey() === key) {
              setActiveViewKey(null);
            }
          };
        },
        openView(pluginId, viewId) {
          const scopedKey = `${pluginId}:${viewId}`;
          const found =
            views().find((v) => v.key === scopedKey) ??
            views().find((v) => v.key === viewId || v.viewId === viewId);
          if (!found) return;
          setActiveViewKey(found.key);
          openViewHandler?.(found.key);
        },
        showNotice(message, level) {
          emitNotice(message, level);
        },
        getSettings(pluginId) {
          return deps.backend.getSettings(pluginId);
        },
        async setSettings(pluginId, patch) {
          const updated = await deps.backend.setSettings(pluginId, patch);
          notifySettingsChange(pluginId, updated);
          deps.events.emit("plugin.settingsChanged", { pluginId, settings: updated });
          return updated;
        },
        subscribeSettings(pluginId, cb) {
          let set = settingsListeners.get(pluginId);
          if (!set) {
            set = new Set();
            settingsListeners.set(pluginId, set);
          }
          set.add(cb);
          return () => {
            const current = settingsListeners.get(pluginId);
            if (!current) return;
            current.delete(cb);
            if (current.size === 0) {
              settingsListeners.delete(pluginId);
            }
          };
        },
        getThemeMode() {
          return deps.theme.getMode();
        },
        applyThemeTokens(ownerId, tokens) {
          return deps.theme.applyTokens(ownerId, tokens);
        },
        clearThemeTokens(ownerId) {
          deps.theme.clearTokens(ownerId);
        },
        setMotionLevel(level) {
          deps.theme.setMotionLevel(level);
        },
        subscribeTheme(cb) {
          return deps.theme.subscribe(cb);
        },
        subscribeEvent(event, cb) {
          return deps.events.subscribe(event, cb);
        },
        provideService(pluginId, name, impl) {
          const record: ProvidedServiceRecord = { pluginId, impl };
          services.set(name, record);
          setServicesVersion((v) => v + 1);
          return () => {
            if (services.get(name) === record) {
              services.delete(name);
              setServicesVersion((v) => v + 1);
            }
          };
        },
        useService(name) {
          return services.get(name)?.impl;
        },
        invokeCapability(pluginId, capability, params) {
          return deps.backend.invokeCapability(pluginId, capability, params);
        },
        registerCleanup(fn) {
          if (finalInstance.disposed) {
            try {
              fn();
            } catch (error) {
              console.error(`[plugin-host] late cleanup error in "${info.id}":`, error);
            }
            return;
          }
          finalInstance.cleanups.push(fn);
        },
      });

      await entry.activate(ctx);

      // If deactivated mid-activation, roll back cleanly.
      if (finalInstance.disposed || activeInstances.get(info.id) !== finalInstance) {
        runCleanups(finalInstance.cleanups, info.id);
        removePluginRegistrations(info.id);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[plugin-host] failed to activate "${info.id}":`, error);
      activeInstances.delete(info.id);
      runCleanups(cleanups, info.id);
      removePluginRegistrations(info.id);
      setPluginError(info.id, message);
      emitNotice(`插件 ${info.name || info.id} 启动失败：${message}`, "error");
    }
  };

  const syncWithList = async (list: InstalledPluginInfo[], reactivateExisting = false) => {
    setPlugins(list);
    const knownIds = new Set(list.map((p) => p.id));

    // Deactivate plugins removed from backend list or no longer enabled.
    for (const activeId of Array.from(activeInstances.keys())) {
      const match = list.find((p) => p.id === activeId);
      if (!knownIds.has(activeId) || !match || match.status !== "enabled" || match.manifestError) {
        await deactivatePlugin(activeId);
      }
    }

    // Activate enabled plugins (isolating each failure).
    for (const item of list) {
      if (item.status === "enabled" && !item.manifestError) {
        if (reactivateExisting || !activeInstances.has(item.id)) {
          await activatePlugin(item);
        }
      }
    }
  };

  const upsertPluginInfo = (info: InstalledPluginInfo) => {
    setPlugins((prev) => {
      const idx = prev.findIndex((p) => p.id === info.id);
      if (idx === -1) return [...prev, info];
      const next = prev.slice();
      next[idx] = info;
      return next;
    });
  };

  const engine: PluginHostEngine = {
    plugins,
    loading,
    runtimeErrors,
    slotsVersion,
    servicesVersion,
    views,
    activeViewKey,

    getSlotEntries(slotId: PluginSlotId, pluginId?: string): RegisteredSlotEntry[] {
      return slots()
        .filter((entry) => entry.slotId === slotId && (!pluginId || entry.pluginId === pluginId))
        .slice()
        .sort((a, b) => a.order - b.order || a.seq - b.seq);
    },

    getService<T = unknown>(name: string): T | undefined {
      if (typeof name !== "string" || !name.trim()) return undefined;
      return services.get(name.trim())?.impl as T | undefined;
    },

    getViewEntry(viewKeyOrId: string | null): RegisteredViewEntry | null {
      if (!viewKeyOrId) return null;
      return (
        views().find((v) => v.key === viewKeyOrId) ??
        views().find((v) => v.viewId === viewKeyOrId) ??
        null
      );
    },

    getViewsForPlugin(pluginId: string): RegisteredViewEntry[] {
      return views().filter((v) => v.pluginId === pluginId);
    },

    isPluginActive(pluginId: string): boolean {
      return activeInstances.has(pluginId);
    },

    setNoticeHandler(handler) {
      noticeHandler = handler;
    },

    setOpenViewHandler(handler) {
      openViewHandler = handler;
    },

    async init(): Promise<void> {
      setLoading(true);
      try {
        const list = await deps.backend.list();
        await syncWithList(list, false);
      } catch (error) {
        console.error("[plugin-host] init failed:", error);
      } finally {
        setLoading(false);
      }
    },

    async refresh(): Promise<InstalledPluginInfo[]> {
      setLoading(true);
      try {
        const list = await deps.backend.list();
        await syncWithList(list, false);
        return list;
      } finally {
        setLoading(false);
      }
    },

    async enablePlugin(pluginId: string): Promise<InstalledPluginInfo> {
      const info = await deps.backend.enable(pluginId);
      upsertPluginInfo(info);
      await activatePlugin(info);
      return info;
    },

    async disablePlugin(pluginId: string): Promise<InstalledPluginInfo> {
      await deactivatePlugin(pluginId);
      const info = await deps.backend.disable(pluginId);
      upsertPluginInfo(info);
      setPluginError(pluginId, null);
      return info;
    },

    async reloadPlugin(pluginId: string): Promise<InstalledPluginInfo | null> {
      await deactivatePlugin(pluginId);
      const list = await deps.backend.list();
      setPlugins(list);
      const found = list.find((p) => p.id === pluginId) ?? null;
      if (found && found.status === "enabled" && !found.manifestError) {
        await activatePlugin(found);
      }
      return found;
    },

    async mountDevPlugin(dirPath: string): Promise<InstalledPluginInfo> {
      const info = await deps.backend.devMount(dirPath);
      upsertPluginInfo(info);
      if (info.status === "enabled" && !info.manifestError) {
        await activatePlugin(info);
      }
      return info;
    },

    async unmountDevPlugin(pluginId: string): Promise<void> {
      await deactivatePlugin(pluginId);
      await deps.backend.devUnmount(pluginId);
      setPlugins((prev) => prev.filter((p) => p.id !== pluginId));
      setPluginError(pluginId, null);
    },

    async inspectPackage(packagePath: string): Promise<PluginPackagePreview> {
      if (!deps.backend.inspectPackage) {
        throw new Error("Package inspection is not supported by the current host backend.");
      }
      return deps.backend.inspectPackage(packagePath);
    },

    async installPackage(
      packagePath: string,
      grantedPermissions?: readonly string[],
    ): Promise<InstalledPluginInfo> {
      const info = await deps.backend.installPackage(packagePath, grantedPermissions);
      upsertPluginInfo(info);
      if (info.status === "enabled" && !info.manifestError) {
        await activatePlugin(info);
      }
      return info;
    },

    async installRemotePlugin(request: RemotePluginInstallRequest): Promise<InstalledPluginInfo> {
      if (!deps.backend.installRemote) {
        throw new Error("Remote plugin installation is not supported by the current host backend.");
      }
      const info = await deps.backend.installRemote(request);
      upsertPluginInfo(info);
      if (info.status === "enabled" && !info.manifestError) {
        await activatePlugin(info);
      }
      return info;
    },

    async setPluginPermissions(
      pluginId: string,
      grantedPermissions: readonly string[],
    ): Promise<InstalledPluginInfo> {
      if (!deps.backend.setGrantedPermissions) {
        throw new Error("Permission updates are not supported by the current host backend.");
      }
      const info = await deps.backend.setGrantedPermissions(pluginId, grantedPermissions);
      upsertPluginInfo(info);
      if (info.status === "enabled" && !info.manifestError) {
        await activatePlugin(info);
      } else if (activeInstances.has(pluginId)) {
        await deactivatePlugin(pluginId);
      }
      return info;
    },

    async getRegistryUrl(): Promise<string> {
      if (!deps.backend.getRegistryUrl) {
        throw new Error("Plugin registry is not supported by the current host backend.");
      }
      return deps.backend.getRegistryUrl();
    },

    async setRegistryUrl(registryUrl: string | null): Promise<string> {
      if (!deps.backend.setRegistryUrl) {
        throw new Error("Plugin registry configuration is not supported by the current host backend.");
      }
      return deps.backend.setRegistryUrl(registryUrl);
    },

    async fetchRegistry(registryUrl?: string | null): Promise<PluginRegistryFetchResult> {
      if (!deps.backend.fetchRegistry) {
        throw new Error("Plugin registry fetch is not supported by the current host backend.");
      }
      return deps.backend.fetchRegistry(registryUrl ?? null);
    },

    async uninstallPlugin(pluginId: string): Promise<void> {
      await deactivatePlugin(pluginId);
      await deps.backend.uninstall(pluginId);
      setPluginError(pluginId, null);
      const list = await deps.backend.list();
      setPlugins(list);
    },

    async purgePlugin(pluginId: string): Promise<void> {
      await deactivatePlugin(pluginId);
      await deps.backend.purge(pluginId);
      setPlugins((prev) => prev.filter((p) => p.id !== pluginId));
      setPluginError(pluginId, null);
    },

    async getPluginSettings(pluginId: string): Promise<Record<string, unknown>> {
      return deps.backend.getSettings(pluginId);
    },

    async setPluginSettings(
      pluginId: string,
      patch: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const updated = await deps.backend.setSettings(pluginId, patch);
      notifySettingsChange(pluginId, updated);
      deps.events.emit("plugin.settingsChanged", { pluginId, settings: updated });
      return updated;
    },

    openPluginView(viewKeyOrId: string): boolean {
      const entry = engine.getViewEntry(viewKeyOrId);
      if (!entry) return false;
      setActiveViewKey(entry.key);
      openViewHandler?.(entry.key);
      return true;
    },

    closePluginView(): void {
      setActiveViewKey(null);
    },

    async deactivateAll(): Promise<void> {
      for (const pluginId of Array.from(activeInstances.keys())) {
        await deactivatePlugin(pluginId);
      }
    },
  };

  return engine;
}
