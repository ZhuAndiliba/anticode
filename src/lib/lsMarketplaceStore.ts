/**
 * SolidJS 1.9 reactive state cache & IPC facade for Antigravity LS Marketplace
 * customizations and Plugin Auth providers.
 *
 * Responsibilities:
 * - Wraps the 7 controlled Rust Tauri commands through `./backend` (`invoke`).
 * - Per-host reactive caches with in-flight Promise deduplication for
 *   `catalogEntries`, `installedPlugins`, and `authProviders` (grouped by plugin).
 * - Automatic cache invalidation, OAuth polling cancellation, and epoch bumping
 *   on `app:account-auth-changed` so switching Google accounts never leaks
 *   previous-account plugin auth state.
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { createSignal, type Accessor, type Setter } from "solid-js";
import { invoke } from "./backend";
import {
  groupAuthProvidersByPlugin,
  isValidCatalogId,
  normalizeAuthAccounts,
  providerNeedsSignIn,
  type MarketplaceCustomizationInfo,
  type MarketplaceInstallResult,
  type PluginAuthProviderItem,
  type PluginAuthSignInMode,
  type StartPluginAuthSignInResult,
  type SubmitPluginAuthSecretResult,
} from "./lsMarketplace";
import type { CustomItem } from "./lsPlugins";

export type CatalogEntryStatus = "idle" | "loading" | "ready" | "not_found" | "error";

export type CatalogEntryState = {
  status: CatalogEntryStatus;
  info: MarketplaceCustomizationInfo | null;
  hasPreview: boolean;
  error: string | null;
  updatedAt: number;
};

export type InstalledPluginsState = {
  status: "idle" | "loading" | "ready" | "error";
  plugins: CustomItem[];
  error: string | null;
  updatedAt: number;
};

export type AuthProvidersState = {
  status: "idle" | "loading" | "ready" | "error";
  providers: PluginAuthProviderItem[];
  byPlugin: Record<string, PluginAuthProviderItem[]>;
  error: string | null;
  updatedAt: number;
};

export type PendingPluginAuthSignIn = {
  host: string;
  pluginId: string;
  provider: string;
  authUrl: string;
  accountId?: string;
  mode: PluginAuthSignInMode;
  startedAt: number;
  epoch: number;
};

export type AccountAuthChangedPayload = {
  host?: string;
  signedIn?: boolean;
};

export type ListPluginAuthProvidersOptions = {
  pluginId?: string;
  syncRemoteSignIns?: boolean;
};

export type StartPluginAuthSignInParams = {
  host: string;
  pluginId: string;
  provider: string;
  accountId?: string;
  addAccount?: boolean;
  openBrowser?: boolean;
};

export type SubmitPluginAuthSecretParams = {
  host: string;
  pluginId: string;
  provider: string;
  secret: string;
  accountId?: string;
  addAccount?: boolean;
};

export type SignOutPluginAuthProviderParams = {
  host: string;
  pluginId: string;
  provider: string;
  accountId?: string;
};

export type SetDefaultPluginAuthAccountParams = {
  host: string;
  pluginId: string;
  provider: string;
  accountId: string;
};

export type LoadCatalogEntryOptions = {
  includePreview?: boolean;
  forceRefresh?: boolean;
};

export type LoadInstalledPluginsOptions = {
  forceRefresh?: boolean;
};

export type LoadAuthProvidersOptions = {
  pluginId?: string;
  syncRemoteSignIns?: boolean;
  forceRefresh?: boolean;
};

export type InvalidateHostPluginStateOptions = {
  /** Immediately refresh installed plugins & auth providers (default: true). */
  refresh?: boolean;
  /** Pass `syncRemoteSignIns: true` when refreshing auth providers. */
  syncRemoteSignIns?: boolean;
  /** Also clear cached catalog metadata for this host (default: false). */
  clearCatalog?: boolean;
  /** Also cancel in-progress OAuth polling and pending sign-ins (default: false). */
  stopPolling?: boolean;
};

export type OAuthPollingOptions = {
  intervalMs?: number;
  timeoutMs?: number;
  onSettled?: (provider: PluginAuthProviderItem | null) => void;
};

type CustomizationInventoryResponse = {
  plugins?: CustomItem[];
};

export type LsMarketplaceStoreDeps = {
  invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  listen?: <T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ) => Promise<UnlistenFn>;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>;
  clearInterval?: (id: ReturnType<typeof globalThis.setInterval>) => void;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout?: (id: ReturnType<typeof globalThis.setTimeout>) => void;
  bindWindowFocus?: (onFocus: () => void) => () => void;
};

const ACCOUNT_AUTH_CHANGED_EVENT = "app:account-auth-changed";
const DEFAULT_OAUTH_POLL_INTERVAL_MS = 2000;
const DEFAULT_OAUTH_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const EMPTY_PROVIDERS: PluginAuthProviderItem[] = [];

function normalizeHost(host: string): string {
  return host.trim();
}

function pendingSignInKey(pluginId: string, provider: string): string {
  return `${pluginId.trim()}::${provider.trim()}`;
}

function makeIdleCatalogState(): CatalogEntryState {
  return {
    status: "idle",
    info: null,
    hasPreview: false,
    error: null,
    updatedAt: 0,
  };
}

function makeIdleInstalledState(): InstalledPluginsState {
  return {
    status: "idle",
    plugins: [],
    error: null,
    updatedAt: 0,
  };
}

function makeIdleAuthState(): AuthProvidersState {
  return {
    status: "idle",
    providers: [],
    byPlugin: {},
    error: null,
    updatedAt: 0,
  };
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

function buildAuthProviderBaseline(provider: PluginAuthProviderItem | null) {
  if (!provider) {
    return {
      hadSnapshot: false,
      needsSignIn: true,
      lastSignInError: "",
      accountSignature: "",
      sawPending: false,
    };
  }
  const accounts = normalizeAuthAccounts(provider);
  const accountSignature = JSON.stringify({
    connected: Boolean(provider.connected),
    identity: provider.identity ?? "",
    needsAuth: Boolean(provider.needsAuth),
    accounts: accounts.map((acc) => ({
      id: acc.accountId,
      alias: acc.alias ?? "",
      identity: acc.identity ?? "",
      needsAuth: Boolean(acc.needsAuth),
      isDefault: Boolean(acc.isDefault),
      label: acc.label ?? "",
      source: acc.source ?? "",
    })),
  });
  return {
    hadSnapshot: true,
    needsSignIn: providerNeedsSignIn(provider),
    lastSignInError: (provider.lastSignInError ?? "").trim(),
    accountSignature,
    sawPending: Boolean(provider.signInPending),
  };
}

function defaultBindWindowFocus(onFocus: () => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  const handleFocus = () => onFocus();
  const handleVisibility = () => {
    if (document.visibilityState === "visible") {
      onFocus();
    }
  };
  window.addEventListener("focus", handleFocus);
  document.addEventListener("visibilitychange", handleVisibility);
  return () => {
    window.removeEventListener("focus", handleFocus);
    document.removeEventListener("visibilitychange", handleVisibility);
  };
}

// --- Direct IPC wrappers for the 7 controlled Tauri commands ----------------

export async function getMarketplaceCustomization(
  host: string,
  catalogId: string,
  includePreview = false,
  invokeFn: <T>(command: string, args?: Record<string, unknown>) => Promise<T> = invoke,
): Promise<MarketplaceCustomizationInfo | null> {
  const cleanHost = normalizeHost(host);
  const cleanId = catalogId.trim();
  if (!cleanHost) throw new Error("host is required");
  if (!isValidCatalogId(cleanId)) {
    throw new Error(`Invalid catalogId: ${catalogId}`);
  }
  const result = await invokeFn<MarketplaceCustomizationInfo | null>(
    "get_marketplace_customization",
    {
      host: cleanHost,
      catalogId: cleanId,
      includePreview: Boolean(includePreview),
    },
  );
  return result ?? null;
}

export async function installMarketplaceCustomization(
  host: string,
  catalogId: string,
  bundleId?: string,
  invokeFn: <T>(command: string, args?: Record<string, unknown>) => Promise<T> = invoke,
): Promise<MarketplaceInstallResult> {
  const cleanHost = normalizeHost(host);
  const cleanId = catalogId.trim();
  if (!cleanHost) throw new Error("host is required");
  if (!isValidCatalogId(cleanId)) {
    throw new Error(`Invalid catalogId: ${catalogId}`);
  }
  const args: Record<string, unknown> = {
    host: cleanHost,
    catalogId: cleanId,
  };
  if (bundleId?.trim()) {
    args.bundleId = bundleId.trim();
  }
  return invokeFn<MarketplaceInstallResult>("install_marketplace_customization", args);
}

export async function listPluginAuthProviders(
  host: string,
  options?: ListPluginAuthProvidersOptions,
  invokeFn: <T>(command: string, args?: Record<string, unknown>) => Promise<T> = invoke,
): Promise<PluginAuthProviderItem[]> {
  const cleanHost = normalizeHost(host);
  if (!cleanHost) throw new Error("host is required");
  const args: Record<string, unknown> = { host: cleanHost };
  if (options?.pluginId?.trim()) {
    args.pluginId = options.pluginId.trim();
  }
  if (options?.syncRemoteSignIns !== undefined) {
    args.syncRemoteSignIns = Boolean(options.syncRemoteSignIns);
  }
  const res = await invokeFn<PluginAuthProviderItem[]>("list_plugin_auth_providers", args);
  return Array.isArray(res) ? res : [];
}

export async function startPluginAuthSignIn(
  params: StartPluginAuthSignInParams,
  invokeFn: <T>(command: string, args?: Record<string, unknown>) => Promise<T> = invoke,
): Promise<StartPluginAuthSignInResult> {
  const cleanHost = normalizeHost(params.host);
  const pluginId = params.pluginId.trim();
  const provider = params.provider.trim();
  if (!cleanHost || !pluginId || !provider) {
    throw new Error("host, pluginId, and provider are required");
  }
  const args: Record<string, unknown> = {
    host: cleanHost,
    pluginId,
    provider,
  };
  if (params.accountId?.trim()) {
    args.accountId = params.accountId.trim();
  }
  if (params.addAccount !== undefined) {
    args.addAccount = Boolean(params.addAccount);
  }
  if (params.openBrowser !== undefined) {
    args.openBrowser = Boolean(params.openBrowser);
  }
  return invokeFn<StartPluginAuthSignInResult>("start_plugin_auth_sign_in", args);
}

export async function submitPluginAuthSecret(
  params: SubmitPluginAuthSecretParams,
  invokeFn: <T>(command: string, args?: Record<string, unknown>) => Promise<T> = invoke,
): Promise<SubmitPluginAuthSecretResult> {
  const cleanHost = normalizeHost(params.host);
  const pluginId = params.pluginId.trim();
  const provider = params.provider.trim();
  if (!cleanHost || !pluginId || !provider) {
    throw new Error("host, pluginId, and provider are required");
  }
  const args: Record<string, unknown> = {
    host: cleanHost,
    pluginId,
    provider,
    secret: params.secret,
  };
  if (params.accountId?.trim()) {
    args.accountId = params.accountId.trim();
  }
  if (params.addAccount !== undefined) {
    args.addAccount = Boolean(params.addAccount);
  }
  return invokeFn<SubmitPluginAuthSecretResult>("submit_plugin_auth_secret", args);
}

export async function signOutPluginAuthProvider(
  params: SignOutPluginAuthProviderParams,
  invokeFn: <T>(command: string, args?: Record<string, unknown>) => Promise<T> = invoke,
): Promise<void> {
  const cleanHost = normalizeHost(params.host);
  const pluginId = params.pluginId.trim();
  const provider = params.provider.trim();
  if (!cleanHost || !pluginId || !provider) {
    throw new Error("host, pluginId, and provider are required");
  }
  const args: Record<string, unknown> = {
    host: cleanHost,
    pluginId,
    provider,
  };
  if (params.accountId?.trim()) {
    args.accountId = params.accountId.trim();
  }
  await invokeFn<void>("sign_out_plugin_auth_provider", args);
}

export async function setDefaultPluginAuthAccount(
  params: SetDefaultPluginAuthAccountParams,
  invokeFn: <T>(command: string, args?: Record<string, unknown>) => Promise<T> = invoke,
): Promise<void> {
  const cleanHost = normalizeHost(params.host);
  const pluginId = params.pluginId.trim();
  const provider = params.provider.trim();
  const accountId = params.accountId.trim();
  if (!cleanHost || !pluginId || !provider || !accountId) {
    throw new Error("host, pluginId, provider, and accountId are required");
  }
  await invokeFn<void>("set_default_plugin_auth_account", {
    host: cleanHost,
    pluginId,
    provider,
    accountId,
  });
}

// --- Reactive per-host store factory ----------------------------------------

type CatalogSignalPair = {
  get: Accessor<CatalogEntryState>;
  set: Setter<CatalogEntryState>;
};

type HostSlot = {
  host: string;
  epoch: Accessor<number>;
  setEpoch: Setter<number>;
  installed: Accessor<InstalledPluginsState>;
  setInstalled: Setter<InstalledPluginsState>;
  auth: Accessor<AuthProvidersState>;
  setAuth: Setter<AuthProvidersState>;
  pendingSignIns: Accessor<Record<string, PendingPluginAuthSignIn>>;
  setPendingSignIns: Setter<Record<string, PendingPluginAuthSignIn>>;
  catalogSignals: Map<string, CatalogSignalPair>;
  pendingCatalog: Map<string, Promise<MarketplaceCustomizationInfo | null>>;
  pendingInstalled: Promise<CustomItem[]> | null;
  pendingAuth: Map<string, Promise<PluginAuthProviderItem[]>>;
  activePollers: Map<string, () => void>;
  subscribers: number;
  everLoadedInstalled: boolean;
  everLoadedAuth: boolean;
  hasFullAuthSnapshot: boolean;
  loadedAuthPlugins: Set<string>;
  installedGen: number;
  authInvalidationGen: number;
  authReqSeq: number;
  fullAuthWrittenSeq: number;
  authScopeGen: Map<string, number>;
  authPluginWrittenSeq: Map<string, number>;
};

export function createLsMarketplaceStore(deps: LsMarketplaceStoreDeps = {}) {
  const invokeFn = deps.invoke ?? invoke;
  const listenFn = deps.listen ?? listen;
  const nowFn = deps.now ?? (() => Date.now());
  const setIntervalFn =
    deps.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clearIntervalFn =
    deps.clearInterval ?? ((id: ReturnType<typeof globalThis.setInterval>) => globalThis.clearInterval(id));
  const setTimeoutFn =
    deps.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimeoutFn =
    deps.clearTimeout ?? ((id: ReturnType<typeof globalThis.setTimeout>) => globalThis.clearTimeout(id));
  const bindWindowFocusFn = deps.bindWindowFocus ?? defaultBindWindowFocus;

  const hosts = new Map<string, HostSlot>();
  let authUnlisten: UnlistenFn | null = null;
  let authListenerPromise: Promise<void> | null = null;
  let disposed = false;

  function getOrCreateHost(rawHost: string): HostSlot {
    const host = normalizeHost(rawHost);
    let slot = hosts.get(host);
    if (slot) return slot;

    const [epoch, setEpoch] = createSignal(0);
    const [installed, setInstalled] = createSignal<InstalledPluginsState>(makeIdleInstalledState());
    const [auth, setAuth] = createSignal<AuthProvidersState>(makeIdleAuthState());
    const [pendingSignIns, setPendingSignIns] = createSignal<
      Record<string, PendingPluginAuthSignIn>
    >({});

    slot = {
      host,
      epoch,
      setEpoch,
      installed,
      setInstalled,
      auth,
      setAuth,
      pendingSignIns,
      setPendingSignIns,
      catalogSignals: new Map(),
      pendingCatalog: new Map(),
      pendingInstalled: null,
      pendingAuth: new Map(),
      activePollers: new Map(),
      subscribers: 0,
      everLoadedInstalled: false,
      everLoadedAuth: false,
      hasFullAuthSnapshot: false,
      loadedAuthPlugins: new Set(),
      installedGen: 0,
      authInvalidationGen: 0,
      authReqSeq: 0,
      fullAuthWrittenSeq: 0,
      authScopeGen: new Map(),
      authPluginWrittenSeq: new Map(),
    };
    hosts.set(host, slot);
    return slot;
  }

  function getOrCreateCatalogSignal(slot: HostSlot, catalogId: string): CatalogSignalPair {
    const key = catalogId.trim();
    let pair = slot.catalogSignals.get(key);
    if (!pair) {
      const [get, set] = createSignal<CatalogEntryState>(makeIdleCatalogState());
      pair = { get, set };
      slot.catalogSignals.set(key, pair);
    }
    return pair;
  }

  function ensureAccountAuthListener(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (authUnlisten || authListenerPromise) {
      return authListenerPromise ?? Promise.resolve();
    }
    // Skip implicit Tauri event registration when running in non-browser Node tests
    // unless a custom `deps.listen` was explicitly supplied.
    if (!deps.listen && typeof window === "undefined") {
      return Promise.resolve();
    }

    authListenerPromise = listenFn<AccountAuthChangedPayload>(
      ACCOUNT_AUTH_CHANGED_EVENT,
      (event) => {
        void handleAccountAuthChanged(event.payload ?? {});
      },
    )
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          authUnlisten = unlisten;
        }
      })
      .catch(() => {
        authListenerPromise = null;
      });

    return authListenerPromise;
  }

  function stopSlotPollers(slot: HostSlot, filterKey?: string): void {
    if (filterKey !== undefined) {
      const cancel = slot.activePollers.get(filterKey);
      if (cancel) {
        slot.activePollers.delete(filterKey);
        cancel();
      }
      return;
    }
    const cancels = Array.from(slot.activePollers.values());
    slot.activePollers.clear();
    for (const cancel of cancels) {
      cancel();
    }
  }

  function clearPendingSignIn(host: string, pluginId: string, provider: string): void {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return;
    const slot = hosts.get(cleanHost);
    if (!slot) return;
    const key = pendingSignInKey(pluginId, provider);
    slot.setPendingSignIns((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function stopOAuthPolling(host: string, pluginId?: string, provider?: string): void {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return;
    const slot = hosts.get(cleanHost);
    if (!slot) return;

    if (pluginId && provider) {
      const key = pendingSignInKey(pluginId, provider);
      stopSlotPollers(slot, key);
      clearPendingSignIn(cleanHost, pluginId, provider);
      return;
    }

    stopSlotPollers(slot);
    slot.setPendingSignIns({});
  }

  function getHostEpoch(host: string): number {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return 0;
    return getOrCreateHost(cleanHost).epoch();
  }

  function getCatalogEntryState(host: string, catalogId: string): CatalogEntryState {
    const cleanHost = normalizeHost(host);
    const cleanId = catalogId.trim();
    if (!cleanHost || !cleanId) return makeIdleCatalogState();
    const slot = getOrCreateHost(cleanHost);
    return getOrCreateCatalogSignal(slot, cleanId).get();
  }

  function getInstalledPluginsState(host: string): InstalledPluginsState {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return makeIdleInstalledState();
    return getOrCreateHost(cleanHost).installed();
  }

  function getInstalledPlugins(host: string): CustomItem[] {
    return getInstalledPluginsState(host).plugins;
  }

  function getAuthProvidersState(host: string): AuthProvidersState {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return makeIdleAuthState();
    return getOrCreateHost(cleanHost).auth();
  }

  function getPluginAuthProviders(host: string, pluginId: string): PluginAuthProviderItem[] {
    const cleanId = pluginId.trim();
    if (!cleanId) return EMPTY_PROVIDERS;
    const state = getAuthProvidersState(host);
    return state.byPlugin[cleanId] ?? EMPTY_PROVIDERS;
  }

  function getPendingSignIn(
    host: string,
    pluginId: string,
    provider: string,
  ): PendingPluginAuthSignIn | null {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return null;
    const map = getOrCreateHost(cleanHost).pendingSignIns();
    return map[pendingSignInKey(pluginId, provider)] ?? null;
  }

  function getHostPendingSignIns(host: string): Record<string, PendingPluginAuthSignIn> {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return {};
    return getOrCreateHost(cleanHost).pendingSignIns();
  }

  function setInstalledPlugins(host: string, plugins: readonly CustomItem[]): void {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return;
    const slot = getOrCreateHost(cleanHost);
    slot.installedGen += 1;
    slot.everLoadedInstalled = true;
    slot.setInstalled({
      status: "ready",
      plugins: plugins.slice(),
      error: null,
      updatedAt: nowFn(),
    });
  }

  function loadCatalogEntry(
    host: string,
    catalogId: string,
    options: LoadCatalogEntryOptions = {},
  ): Promise<MarketplaceCustomizationInfo | null> {
    const cleanHost = normalizeHost(host);
    const cleanId = catalogId.trim();
    if (!cleanHost) return Promise.resolve(null);

    void ensureAccountAuthListener();
    const slot = getOrCreateHost(cleanHost);
    const pair = getOrCreateCatalogSignal(slot, cleanId);

    if (!isValidCatalogId(cleanId)) {
      pair.set({
        status: "error",
        info: null,
        hasPreview: false,
        error: `Invalid catalogId: ${catalogId}`,
        updatedAt: nowFn(),
      });
      return Promise.resolve(null);
    }

    const includePreview = Boolean(options.includePreview);
    const forceRefresh = Boolean(options.forceRefresh);
    const current = pair.get();

    if (!forceRefresh) {
      if (current.status === "ready" && (!includePreview || current.hasPreview)) {
        return Promise.resolve(current.info);
      }
      if (current.status === "not_found") {
        return Promise.resolve(null);
      }
    }

    const dedupeKey = `${cleanId}::${includePreview ? "preview" : "summary"}`;
    const existing = slot.pendingCatalog.get(dedupeKey);
    if (existing) {
      return existing;
    }
    // If a preview request is already in flight and caller only needs summary, share it.
    if (!includePreview) {
      const existingPreview = slot.pendingCatalog.get(`${cleanId}::preview`);
      if (existingPreview) {
        return existingPreview;
      }
    }

    const reqEpoch = slot.epoch();
    if (current.status === "idle" || current.status === "error" || forceRefresh) {
      pair.set({
        ...current,
        status: "loading",
        error: null,
      });
    }

    const promise = getMarketplaceCustomization(cleanHost, cleanId, includePreview, invokeFn)
      .then((info) => {
        if (slot.epoch() !== reqEpoch) {
          return info;
        }
        if (info === null) {
          pair.set({
            status: "not_found",
            info: null,
            hasPreview: false,
            error: null,
            updatedAt: nowFn(),
          });
          return null;
        }
        const prev = pair.get();
        // Never downgrade a cached preview readme when a summary call resolves later.
        const mergedInfo =
          !includePreview && prev.hasPreview && prev.info?.readme && !info.readme
            ? { ...info, readme: prev.info.readme }
            : info;
        pair.set({
          status: "ready",
          info: mergedInfo,
          hasPreview: includePreview || prev.hasPreview || Boolean(mergedInfo.readme),
          error: null,
          updatedAt: nowFn(),
        });
        return mergedInfo;
      })
      .catch((err) => {
        if (slot.epoch() === reqEpoch) {
          const prev = pair.get();
          pair.set({
            status: prev.info ? "ready" : "error",
            info: prev.info,
            hasPreview: prev.hasPreview,
            error: formatError(err),
            updatedAt: nowFn(),
          });
        }
        throw err;
      })
      .finally(() => {
        if (slot.pendingCatalog.get(dedupeKey) === promise) {
          slot.pendingCatalog.delete(dedupeKey);
        }
      });

    slot.pendingCatalog.set(dedupeKey, promise);
    return promise;
  }

  function loadInstalledPlugins(
    host: string,
    options: LoadInstalledPluginsOptions = {},
  ): Promise<CustomItem[]> {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return Promise.resolve([]);

    void ensureAccountAuthListener();
    const slot = getOrCreateHost(cleanHost);
    slot.everLoadedInstalled = true;

    const current = slot.installed();
    if (!options.forceRefresh && current.status === "ready") {
      return Promise.resolve(current.plugins);
    }
    if (slot.pendingInstalled) {
      return slot.pendingInstalled;
    }

    const reqEpoch = slot.epoch();
    const reqGen = ++slot.installedGen;
    slot.setInstalled({
      ...current,
      status: "loading",
      error: null,
    });

    const promise = invokeFn<CustomizationInventoryResponse>("list_customizations", {
      host: cleanHost,
    })
      .then((res) => {
        const plugins = Array.isArray(res?.plugins) ? res.plugins : [];
        if (slot.epoch() === reqEpoch && slot.installedGen === reqGen) {
          slot.setInstalled({
            status: "ready",
            plugins,
            error: null,
            updatedAt: nowFn(),
          });
        }
        return plugins;
      })
      .catch((err) => {
        if (slot.epoch() === reqEpoch && slot.installedGen === reqGen) {
          const prev = slot.installed();
          slot.setInstalled({
            status: "error",
            plugins: prev.plugins,
            error: formatError(err),
            updatedAt: nowFn(),
          });
        }
        throw err;
      })
      .finally(() => {
        if (slot.pendingInstalled === promise) {
          slot.pendingInstalled = null;
        }
      });

    slot.pendingInstalled = promise;
    return promise;
  }

  function loadAuthProviders(
    host: string,
    options: LoadAuthProvidersOptions = {},
  ): Promise<PluginAuthProviderItem[]> {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return Promise.resolve([]);

    void ensureAccountAuthListener();
    const slot = getOrCreateHost(cleanHost);
    slot.everLoadedAuth = true;

    const pluginFilter = options.pluginId?.trim() || "";
    const syncRemote = Boolean(options.syncRemoteSignIns);
    const forceRefresh = Boolean(options.forceRefresh);
    const current = slot.auth();

    if (!forceRefresh && !syncRemote && current.status === "ready") {
      if (!pluginFilter && slot.hasFullAuthSnapshot) {
        return Promise.resolve(current.providers);
      }
      if (
        pluginFilter &&
        (slot.hasFullAuthSnapshot ||
          slot.loadedAuthPlugins.has(pluginFilter) ||
          pluginFilter in current.byPlugin)
      ) {
        return Promise.resolve(current.byPlugin[pluginFilter] ?? EMPTY_PROVIDERS);
      }
    }

    const dedupeKey = `${pluginFilter}::${syncRemote ? "sync" : "local"}`;
    const existing = slot.pendingAuth.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const reqEpoch = slot.epoch();
    const reqInvalidationGen = slot.authInvalidationGen;
    const reqSeq = ++slot.authReqSeq;
    const scopeKey = pluginFilter;
    const reqScopeGen = (slot.authScopeGen.get(scopeKey) ?? 0) + 1;
    slot.authScopeGen.set(scopeKey, reqScopeGen);

    if (!pluginFilter) {
      slot.setAuth({
        ...current,
        status: "loading",
        error: null,
      });
    }

    const isStillValid = () =>
      slot.epoch() === reqEpoch &&
      slot.authInvalidationGen === reqInvalidationGen &&
      slot.authScopeGen.get(scopeKey) === reqScopeGen;

    const promise = listPluginAuthProviders(
      cleanHost,
      {
        pluginId: pluginFilter || undefined,
        syncRemoteSignIns: options.syncRemoteSignIns,
      },
      invokeFn,
    )
      .then((providers) => {
        if (!isStillValid()) {
          return providers;
        }
        if (pluginFilter) {
          if (reqSeq < slot.fullAuthWrittenSeq) {
            return providers;
          }
          slot.loadedAuthPlugins.add(pluginFilter);
          slot.authPluginWrittenSeq.set(pluginFilter, reqSeq);
          const prev = slot.auth();
          const retained = prev.providers.filter((item) => item.plugin !== pluginFilter);
          const merged = [...retained, ...providers];
          slot.setAuth({
            status: "ready",
            providers: merged,
            byPlugin: groupAuthProvidersByPlugin(merged),
            error: null,
            updatedAt: nowFn(),
          });
        } else {
          const prev = slot.auth();
          // Preserve fresher plugin-scoped writes that started after this full request.
          const newerPlugins = new Set<string>();
          for (const [pid, writtenSeq] of slot.authPluginWrittenSeq.entries()) {
            if (writtenSeq > reqSeq) {
              newerPlugins.add(pid);
            }
          }
          let merged = providers;
          if (newerPlugins.size > 0) {
            const fromFull = providers.filter((item) => !newerPlugins.has(item.plugin));
            const preservedNewer = prev.providers.filter((item) => newerPlugins.has(item.plugin));
            merged = [...fromFull, ...preservedNewer];
          }
          slot.hasFullAuthSnapshot = true;
          slot.fullAuthWrittenSeq = reqSeq;
          slot.setAuth({
            status: "ready",
            providers: merged,
            byPlugin: groupAuthProvidersByPlugin(merged),
            error: null,
            updatedAt: nowFn(),
          });
        }
        return providers;
      })
      .catch((err) => {
        if (isStillValid()) {
          const prev = slot.auth();
          const nextStatus = pluginFilter && slot.hasFullAuthSnapshot ? prev.status : "error";
          slot.setAuth({
            status: nextStatus,
            providers: prev.providers,
            byPlugin: prev.byPlugin,
            error: formatError(err),
            updatedAt: nowFn(),
          });
        }
        throw err;
      })
      .finally(() => {
        if (slot.pendingAuth.get(dedupeKey) === promise) {
          slot.pendingAuth.delete(dedupeKey);
        }
      });

    slot.pendingAuth.set(dedupeKey, promise);
    return promise;
  }

  async function installCustomization(
    host: string,
    catalogId: string,
    options: { bundleId?: string; refreshAfterSuccess?: boolean } = {},
  ): Promise<MarketplaceInstallResult> {
    const result = await installMarketplaceCustomization(
      host,
      catalogId,
      options.bundleId,
      invokeFn,
    );
    if (result.success && options.refreshAfterSuccess !== false) {
      await invalidateHostPluginState(host, { syncRemoteSignIns: true });
    }
    return result;
  }

  async function beginOAuthSignIn(
    params: StartPluginAuthSignInParams,
  ): Promise<StartPluginAuthSignInResult> {
    const cleanHost = normalizeHost(params.host);
    const slot = getOrCreateHost(cleanHost);
    void ensureAccountAuthListener();
    const reqEpoch = slot.epoch();

    const result = await startPluginAuthSignIn(params, invokeFn);
    if (slot.epoch() === reqEpoch) {
      const key = pendingSignInKey(params.pluginId, params.provider);
      slot.setPendingSignIns((prev) => ({
        ...prev,
        [key]: {
          host: cleanHost,
          pluginId: params.pluginId.trim(),
          provider: params.provider.trim(),
          authUrl: result.authUrl,
          accountId: result.accountId,
          mode: result.mode,
          startedAt: nowFn(),
          epoch: reqEpoch,
        },
      }));
    }
    return result;
  }

  function startOAuthPolling(
    host: string,
    pluginId: string,
    provider: string,
    options: OAuthPollingOptions = {},
  ): () => void {
    const cleanHost = normalizeHost(host);
    const cleanPlugin = pluginId.trim();
    const cleanProvider = provider.trim();
    if (!cleanHost || !cleanPlugin || !cleanProvider) {
      return () => {};
    }

    void ensureAccountAuthListener();
    const slot = getOrCreateHost(cleanHost);
    const key = pendingSignInKey(cleanPlugin, cleanProvider);
    // Replace any existing poller for the same plugin/provider.
    stopSlotPollers(slot, key);

    const startEpoch = slot.epoch();
    const intervalMs = options.intervalMs ?? DEFAULT_OAUTH_POLL_INTERVAL_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_POLL_TIMEOUT_MS;

    const initialProvider =
      slot
        .auth()
        .providers.find(
          (item) => item.plugin === cleanPlugin && item.provider === cleanProvider,
        ) ?? null;
    let baseline = buildAuthProviderBaseline(initialProvider);
    let sawPending = baseline.sawPending;
    let sawClearedInitialError = baseline.lastSignInError === "";

    let stopped = false;
    let pollingInFlight = false;
    let intervalHandle: ReturnType<typeof globalThis.setInterval> | null = null;
    let timeoutHandle: ReturnType<typeof globalThis.setTimeout> | null = null;
    let unbindFocus: (() => void) | null = null;

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      if (intervalHandle !== null) {
        clearIntervalFn(intervalHandle);
        intervalHandle = null;
      }
      if (timeoutHandle !== null) {
        clearTimeoutFn(timeoutHandle);
        timeoutHandle = null;
      }
      if (unbindFocus) {
        unbindFocus();
        unbindFocus = null;
      }
      if (slot.activePollers.get(key) === cleanup) {
        slot.activePollers.delete(key);
      }
    };

    const tick = async () => {
      if (stopped || pollingInFlight) return;
      if (slot.epoch() !== startEpoch) {
        cleanup();
        return;
      }
      pollingInFlight = true;
      try {
        const providers = await loadAuthProviders(cleanHost, {
          forceRefresh: true,
          syncRemoteSignIns: true,
        });
        if (stopped || slot.epoch() !== startEpoch) {
          cleanup();
          return;
        }
        const matched =
          providers.find(
            (item) => item.plugin === cleanPlugin && item.provider === cleanProvider,
          ) ?? null;
        if (!matched) return;

        // If polling started without any cached baseline and the first snapshot shows
        // an unconnected optional provider (so `providerNeedsSignIn` is already false),
        // capture this frame as the baseline instead of settling prematurely.
        if (
          !baseline.hadSnapshot &&
          !matched.connected &&
          normalizeAuthAccounts(matched).length === 0
        ) {
          baseline = buildAuthProviderBaseline(matched);
          sawPending = baseline.sawPending;
          sawClearedInitialError = baseline.lastSignInError === "";
          return;
        }

        if (matched.signInPending) {
          sawPending = true;
        }

        const currentError = (matched.lastSignInError ?? "").trim();
        if (!currentError) {
          sawClearedInitialError = true;
        }

        const hasNewError =
          currentError !== "" &&
          (sawClearedInitialError || currentError !== baseline.lastSignInError);

        if (hasNewError) {
          cleanup();
          clearPendingSignIn(cleanHost, cleanPlugin, cleanProvider);
          options.onSettled?.(matched);
          return;
        }

        if (matched.signInPending) {
          return;
        }

        const currentBaseline = buildAuthProviderBaseline(matched);
        const signatureChanged =
          baseline.hadSnapshot && currentBaseline.accountSignature !== baseline.accountSignature;

        const completed = baseline.needsSignIn
          ? !currentBaseline.needsSignIn || (sawPending && signatureChanged)
          : signatureChanged || sawPending;

        if (completed) {
          cleanup();
          clearPendingSignIn(cleanHost, cleanPlugin, cleanProvider);
          options.onSettled?.(matched);
        }
      } catch {
        // Keep polling on transient errors until timeout or account change.
      } finally {
        pollingInFlight = false;
      }
    };

    slot.activePollers.set(key, cleanup);
    intervalHandle = setIntervalFn(() => {
      void tick();
    }, intervalMs);
    timeoutHandle = setTimeoutFn(() => {
      cleanup();
      clearPendingSignIn(cleanHost, cleanPlugin, cleanProvider);
      options.onSettled?.(null);
    }, timeoutMs);
    unbindFocus = bindWindowFocusFn(() => {
      void tick();
    });

    return cleanup;
  }

  async function completeAuthSecret(
    params: SubmitPluginAuthSecretParams,
  ): Promise<SubmitPluginAuthSecretResult> {
    const result = await submitPluginAuthSecret(params, invokeFn);
    stopOAuthPolling(params.host, params.pluginId, params.provider);
    await loadAuthProviders(params.host, {
      forceRefresh: true,
      syncRemoteSignIns: true,
    }).catch(() => {});
    return result;
  }

  async function signOutProvider(params: SignOutPluginAuthProviderParams): Promise<void> {
    await signOutPluginAuthProvider(params, invokeFn);
    stopOAuthPolling(params.host, params.pluginId, params.provider);
    await loadAuthProviders(params.host, {
      forceRefresh: true,
      syncRemoteSignIns: true,
    }).catch(() => {});
  }

  async function setDefaultAccount(params: SetDefaultPluginAuthAccountParams): Promise<void> {
    await setDefaultPluginAuthAccount(params, invokeFn);
    await loadAuthProviders(params.host, {
      forceRefresh: true,
    }).catch(() => {});
  }

  async function invalidateHostPluginState(
    host: string,
    options: InvalidateHostPluginStateOptions = {},
  ): Promise<void> {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return;
    const slot = getOrCreateHost(cleanHost);

    slot.installedGen += 1;
    slot.authInvalidationGen += 1;
    slot.fullAuthWrittenSeq = 0;
    slot.authScopeGen.clear();
    slot.authPluginWrittenSeq.clear();
    slot.loadedAuthPlugins.clear();
    slot.hasFullAuthSnapshot = false;
    slot.pendingInstalled = null;
    slot.pendingAuth.clear();

    if (options.clearCatalog) {
      slot.pendingCatalog.clear();
      for (const pair of slot.catalogSignals.values()) {
        pair.set(makeIdleCatalogState());
      }
    }

    if (options.stopPolling) {
      stopSlotPollers(slot);
      slot.setPendingSignIns({});
    }

    if (options.refresh === false) {
      slot.setInstalled((prev) => ({ ...prev, status: "idle" }));
      slot.setAuth((prev) => ({ ...prev, status: "idle" }));
      return;
    }

    await Promise.allSettled([
      loadInstalledPlugins(cleanHost, { forceRefresh: true }),
      loadAuthProviders(cleanHost, {
        forceRefresh: true,
        syncRemoteSignIns: options.syncRemoteSignIns,
      }),
    ]);
  }

  function subscribeHost(host: string): () => void {
    const cleanHost = normalizeHost(host);
    if (!cleanHost) return () => {};
    void ensureAccountAuthListener();
    const slot = getOrCreateHost(cleanHost);
    slot.subscribers += 1;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      slot.subscribers = Math.max(0, slot.subscribers - 1);
    };
  }

  async function handleAccountAuthChanged(payload: AccountAuthChangedPayload): Promise<void> {
    const targetHost = payload.host ? normalizeHost(payload.host) : "";
    const targets: HostSlot[] = targetHost
      ? [getOrCreateHost(targetHost)]
      : Array.from(hosts.values());

    const refreshTasks: Promise<unknown>[] = [];

    for (const slot of targets) {
      // 1. Bump epoch so any in-flight responses from the previous account are discarded.
      slot.setEpoch((n) => n + 1);

      // 2. Immediately cancel all in-progress OAuth polling and clear pending sign-in UI state.
      stopSlotPollers(slot);
      slot.setPendingSignIns({});

      // 3. Clear in-flight request deduplication maps and reset authProviders cache.
      slot.installedGen += 1;
      slot.authInvalidationGen += 1;
      slot.fullAuthWrittenSeq = 0;
      slot.authScopeGen.clear();
      slot.authPluginWrittenSeq.clear();
      slot.loadedAuthPlugins.clear();
      slot.hasFullAuthSnapshot = false;
      slot.pendingAuth.clear();
      slot.pendingInstalled = null;
      slot.pendingCatalog.clear();
      slot.setAuth(makeIdleAuthState());

      const hasConsumers =
        slot.subscribers > 0 || slot.everLoadedInstalled || slot.everLoadedAuth;

      if (payload.signedIn === true) {
        if (hasConsumers) {
          refreshTasks.push(
            loadInstalledPlugins(slot.host, { forceRefresh: true }).catch(() => {}),
            loadAuthProviders(slot.host, {
              forceRefresh: true,
              syncRemoteSignIns: true,
            }).catch(() => {}),
          );
        }
      } else {
        // Signed out: reset installed plugins cache status so stale account-scoped data is not reused.
        slot.setInstalled(makeIdleInstalledState());
      }
    }

    if (refreshTasks.length > 0) {
      await Promise.allSettled(refreshTasks);
    }
  }

  function dispose(): void {
    disposed = true;
    if (authUnlisten) {
      authUnlisten();
      authUnlisten = null;
    }
    for (const slot of hosts.values()) {
      stopSlotPollers(slot);
      slot.pendingCatalog.clear();
      slot.pendingAuth.clear();
      slot.pendingInstalled = null;
    }
    hosts.clear();
  }

  return {
    // Low-level RPC methods bound to store's invokeFn
    getMarketplaceCustomization: (host: string, catalogId: string, includePreview = false) =>
      getMarketplaceCustomization(host, catalogId, includePreview, invokeFn),
    installMarketplaceCustomization: (host: string, catalogId: string, bundleId?: string) =>
      installMarketplaceCustomization(host, catalogId, bundleId, invokeFn),
    listPluginAuthProviders: (host: string, options?: ListPluginAuthProvidersOptions) =>
      listPluginAuthProviders(host, options, invokeFn),
    startPluginAuthSignIn: (params: StartPluginAuthSignInParams) =>
      startPluginAuthSignIn(params, invokeFn),
    submitPluginAuthSecret: (params: SubmitPluginAuthSecretParams) =>
      submitPluginAuthSecret(params, invokeFn),
    signOutPluginAuthProvider: (params: SignOutPluginAuthProviderParams) =>
      signOutPluginAuthProvider(params, invokeFn),
    setDefaultPluginAuthAccount: (params: SetDefaultPluginAuthAccountParams) =>
      setDefaultPluginAuthAccount(params, invokeFn),

    // Reactive accessors
    getHostEpoch,
    getCatalogEntryState,
    getInstalledPluginsState,
    getInstalledPlugins,
    getAuthProvidersState,
    getPluginAuthProviders,
    getPendingSignIn,
    getHostPendingSignIns,

    // Cache loaders & mutations
    loadCatalogEntry,
    loadInstalledPlugins,
    setInstalledPlugins,
    loadAuthProviders,
    installCustomization,
    beginOAuthSignIn,
    startOAuthPolling,
    stopOAuthPolling,
    clearPendingSignIn,
    completeAuthSecret,
    signOutProvider,
    setDefaultAccount,

    // Invalidation & lifecycle
    subscribeHost,
    invalidateHostPluginState,
    handleAccountAuthChanged,
    ensureAccountAuthListener,
    dispose,
  };
}

export type LsMarketplaceStore = ReturnType<typeof createLsMarketplaceStore>;

export const lsMarketplaceStore: LsMarketplaceStore = createLsMarketplaceStore();

// Auto-bind account-auth listener when loaded in a browser/WebView runtime.
if (typeof window !== "undefined") {
  void lsMarketplaceStore.ensureAccountAuthListener();
}

export const getHostMarketplaceEpoch = lsMarketplaceStore.getHostEpoch;
export const getCatalogEntryState = lsMarketplaceStore.getCatalogEntryState;
export const getInstalledPluginsState = lsMarketplaceStore.getInstalledPluginsState;
export const getInstalledPlugins = lsMarketplaceStore.getInstalledPlugins;
export const getAuthProvidersState = lsMarketplaceStore.getAuthProvidersState;
export const getPluginAuthProviders = lsMarketplaceStore.getPluginAuthProviders;
export const getPendingSignIn = lsMarketplaceStore.getPendingSignIn;
export const getHostPendingSignIns = lsMarketplaceStore.getHostPendingSignIns;
export const loadCatalogEntry = lsMarketplaceStore.loadCatalogEntry;
export const loadInstalledPlugins = lsMarketplaceStore.loadInstalledPlugins;
export const setInstalledPlugins = lsMarketplaceStore.setInstalledPlugins;
export const loadAuthProviders = lsMarketplaceStore.loadAuthProviders;
export const installCustomization = lsMarketplaceStore.installCustomization;
export const beginOAuthSignIn = lsMarketplaceStore.beginOAuthSignIn;
export const startOAuthPolling = lsMarketplaceStore.startOAuthPolling;
export const stopOAuthPolling = lsMarketplaceStore.stopOAuthPolling;
export const clearPendingSignIn = lsMarketplaceStore.clearPendingSignIn;
export const completeAuthSecret = lsMarketplaceStore.completeAuthSecret;
export const signOutProvider = lsMarketplaceStore.signOutProvider;
export const setDefaultAccount = lsMarketplaceStore.setDefaultAccount;
export const subscribeMarketplaceHost = lsMarketplaceStore.subscribeHost;
export const invalidateHostPluginState = lsMarketplaceStore.invalidateHostPluginState;
