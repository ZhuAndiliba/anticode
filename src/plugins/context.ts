import type {
  CleanupFn,
  Disposable,
  MotionLevel,
  PluginContext,
  PluginContextDeps,
  PluginNoticeLevel,
  PluginSlotId,
  PluginSlotRenderer,
  PluginViewRenderer,
  ThemeTokenMap,
} from "./types";

const VALID_SLOTS = new Set<string>([
  "wallpaper",
  "sidebar.section",
  "composer.status",
  "settings.panel",
  "browser.panel",
]);

const VALID_NOTICE_LEVELS = new Set<string>(["info", "success", "warn", "error"]);

function makeDisposable(disposeFn: () => void): Disposable {
  let disposed = false;
  const run = () => {
    if (disposed) return;
    disposed = true;
    disposeFn();
  };
  return Object.freeze({ dispose: run });
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    throw new Error("Plugin baseUrl is empty");
  }
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

export function resolvePluginAssetUrl(baseUrl: string, relPath: string): string {
  if (typeof relPath !== "string" || !relPath.trim()) {
    throw new Error("Asset relative path must be a non-empty string");
  }
  const clean = relPath.trim().replace(/\\/g, "/");
  if (clean.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) {
    throw new Error(`Asset path must be relative to plugin root: "${relPath}"`);
  }
  const segments = clean.split("/");
  if (segments.some((seg) => seg === ".." || seg.includes("\0"))) {
    throw new Error(`Asset path must not traverse parent directories: "${relPath}"`);
  }

  const normalizedBase = normalizeBaseUrl(baseUrl);
  const resolved = new URL(clean, normalizedBase).toString();
  if (!resolved.startsWith(normalizedBase)) {
    throw new Error(`Resolved asset URL escapes plugin root: "${relPath}"`);
  }
  return resolved;
}

function hasPermission(deps: PluginContextDeps, permission: string): boolean {
  return (
    deps.info.permissions.includes(permission) &&
    deps.info.grantedPermissions.includes(permission)
  );
}

/**
 * Builds an `Object.freeze()`d narrow `PluginContext` for a single plugin instance.
 * Never exposes raw Tauri `invoke`, host signals, or mutable host references.
 */
export function createPluginContext(deps: PluginContextDeps): PluginContext {
  const pluginId = deps.info.id;
  const baseUrl = normalizeBaseUrl(deps.info.baseUrl);
  let tokenGeneration = 0;

  const trackDisposable = (cleanup: () => void): Disposable => {
    const d = makeDisposable(cleanup);
    deps.registerCleanup(() => d.dispose());
    return d;
  };

  const ui = Object.freeze({
    registerSlot(slotId: PluginSlotId, renderer: PluginSlotRenderer): Disposable {
      if (!VALID_SLOTS.has(slotId)) {
        throw new Error(`Unsupported plugin slot "${String(slotId)}"`);
      }
      if (!renderer || typeof renderer.mount !== "function") {
        throw new Error(`Slot renderer for "${slotId}" must provide a mount(container, ctx) function`);
      }
      const unregister = deps.registerSlot(pluginId, slotId, renderer);
      return trackDisposable(unregister);
    },

    registerView(viewId: string, renderer: PluginViewRenderer): Disposable {
      if (typeof viewId !== "string" || !viewId.trim()) {
        throw new Error("View ID must be a non-empty string");
      }
      if (!renderer || typeof renderer.mount !== "function") {
        throw new Error(`View renderer for "${viewId}" must provide a mount(container, ctx) function`);
      }
      const unregister = deps.registerView(pluginId, viewId.trim(), renderer);
      return trackDisposable(unregister);
    },

    openView(viewId: string): void {
      if (typeof viewId !== "string" || !viewId.trim()) return;
      deps.openView(pluginId, viewId.trim());
    },

    showNotice(message: string, level: PluginNoticeLevel = "info"): void {
      if (typeof message !== "string" || !message.trim()) return;
      const safeLevel: PluginNoticeLevel = VALID_NOTICE_LEVELS.has(level) ? level : "info";
      deps.showNotice(message.trim(), safeLevel);
    },
  });

  const settings = Object.freeze({
    async getAll<T extends Record<string, unknown> = Record<string, unknown>>(): Promise<T> {
      const value = await deps.getSettings(pluginId);
      return (value && typeof value === "object" ? { ...value } : {}) as T;
    },

    async set<T extends Record<string, unknown> = Record<string, unknown>>(
      patch: Record<string, unknown>,
    ): Promise<T> {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new Error("Settings patch must be a plain object");
      }
      const updated = await deps.setSettings(pluginId, { ...patch });
      return (updated && typeof updated === "object" ? { ...updated } : {}) as T;
    },

    onChange(cb: (next: Record<string, unknown>) => void): Disposable {
      if (typeof cb !== "function") {
        throw new Error("settings.onChange callback must be a function");
      }
      const unsub = deps.subscribeSettings(pluginId, cb);
      return trackDisposable(unsub);
    },
  });

  const theme = Object.freeze({
    getMode() {
      const mode = deps.getThemeMode();
      return Object.freeze({
        resolved: mode.resolved,
        motionLevel: mode.motionLevel,
      });
    },

    applyTokens(tokens: ThemeTokenMap): Disposable {
      if (!hasPermission(deps, "theme.tokens")) {
        throw new Error(
          `Permission denied: plugin "${pluginId}" must declare and be granted "theme.tokens" to apply theme tokens`,
        );
      }
      if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) {
        throw new Error("theme.applyTokens requires a token record object");
      }
      tokenGeneration += 1;
      const myGen = tokenGeneration;
      deps.applyThemeTokens(pluginId, { ...tokens });

      return trackDisposable(() => {
        if (tokenGeneration === myGen) {
          deps.clearThemeTokens(pluginId);
        }
      });
    },

    setMotionLevel(level: MotionLevel): void {
      if (level !== "full" && level !== "reduced") {
        throw new Error(`Invalid motion level "${String(level)}"; expected "full" or "reduced"`);
      }
      deps.setMotionLevel(level);
    },

    onChange(cb: (state: { readonly resolved: "dark" | "light"; readonly motionLevel: MotionLevel }) => void): Disposable {
      if (typeof cb !== "function") {
        throw new Error("theme.onChange callback must be a function");
      }
      const unsub = deps.subscribeTheme((snapshot) => {
        cb(Object.freeze({ resolved: snapshot.resolved, motionLevel: snapshot.motionLevel }));
      });
      return trackDisposable(unsub);
    },
  });

  const events = Object.freeze({
    subscribe(event: string, cb: (payload: unknown) => void): Disposable {
      if (typeof cb !== "function") {
        throw new Error("events.subscribe callback must be a function");
      }
      const unsub = deps.subscribeEvent(event, cb);
      return trackDisposable(unsub);
    },
  });

  const services = Object.freeze({
    provide<T = unknown>(name: string, impl: T): Disposable {
      if (typeof name !== "string" || !name.trim()) {
        throw new Error("Service name must be a non-empty string");
      }
      const unreg = deps.provideService(pluginId, name.trim(), impl);
      return trackDisposable(unreg);
    },

    use<T = unknown>(name: string): T | undefined {
      if (typeof name !== "string" || !name.trim()) return undefined;
      return deps.useService(name.trim()) as T | undefined;
    },
  });

  const bridge = Object.freeze({
    async call<T = unknown>(capability: string, params?: Record<string, unknown>): Promise<T> {
      if (typeof capability !== "string" || !capability.trim()) {
        throw new Error("Capability name must be a non-empty string");
      }
      const safeParams = params && typeof params === "object" && !Array.isArray(params) ? { ...params } : {};
      return (await deps.invokeCapability(pluginId, capability.trim(), safeParams)) as T;
    },
  });

  const ctx: PluginContext = Object.freeze({
    apiVersion: 4 as const,
    pluginId,
    hostVersion: deps.hostVersion,
    assetUrl(relPath: string): string {
      return resolvePluginAssetUrl(baseUrl, relPath);
    },
    ui,
    settings,
    theme,
    events,
    services,
    bridge,
    onCleanup(fn: CleanupFn | Disposable): void {
      if (typeof fn === "function") {
        deps.registerCleanup(fn);
      } else if (fn && typeof fn === "object" && typeof fn.dispose === "function") {
        deps.registerCleanup(() => fn.dispose());
      } else {
        throw new Error("onCleanup expects a function or Disposable");
      }
    },
  });

  return ctx;
}
