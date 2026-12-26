export type {
  BrowserObserveConsoleError,
  BrowserObserveControlState,
  BrowserObserveSnapshot,
  BrowserObserveTab,
  CleanupFn,
  Disposable,
  InstalledPluginInfo,
  MotionLevel,
  PluginApiVersion,
  PluginBridgeApi,
  PluginContext,
  PluginEventsApi,
  PluginManifest,
  PluginManifestContributes,
  PluginManifestViewContribution,
  PluginModule,
  PluginNoticeLevel,
  PluginServicesApi,
  PluginSettingsApi,
  PluginSettingsSchema,
  PluginSettingsSchemaProperty,
  PluginSettingsSchemaPropertyType,
  PluginSlotId,
  PluginSlotRenderer,
  PluginSource,
  PluginStatus,
  PluginThemeApi,
  PluginUiApi,
  PluginViewRenderer,
  ResolvedTheme,
  SanitizedHostInfo,
  SlotMountContext,
  StoragePluginDeleteResult,
  StoragePluginGetResult,
  StoragePluginListResult,
  StoragePluginSetResult,
  SwarmSkin,
  SwarmSkinBee,
  SwarmSkinBeeHat,
  SwarmSkinDelivery,
  SwarmSkinEmissiveVoxelBox,
  SwarmSkinEnvironment,
  SwarmSkinHive,
  SwarmSkinLighting,
  SwarmSkinParticles,
  SwarmSkinPerch,
  SwarmSkinProp,
  SwarmSkinProvider,
  SwarmSkinTwinkle,
  SwarmSkinVoxelBox,
  TelemetryDayBucket,
  TelemetryReadSummary,
  ThemeState,
  ThemeTokenMap,
} from "../../packages/plugin-api/index.d.ts";

import type {
  InstalledPluginInfo,
  MotionLevel,
  PluginContext,
  PluginModule,
  PluginNoticeLevel,
  PluginSlotId,
  PluginSlotRenderer,
  PluginViewRenderer,
  ThemeState,
  ThemeTokenMap,
} from "../../packages/plugin-api/index.d.ts";

export const ALLOWED_PLUGIN_SLOTS: readonly PluginSlotId[] = [
  "wallpaper",
  "sidebar.section",
  "composer.status",
  "settings.panel",
  "browser.panel",
] as const;

export interface RegisteredSlotEntry {
  readonly key: string;
  readonly pluginId: string;
  readonly slotId: PluginSlotId;
  readonly order: number;
  readonly seq: number;
  readonly renderer: PluginSlotRenderer;
}

export interface RegisteredViewEntry {
  readonly key: string;
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly icon?: string;
  readonly renderer: PluginViewRenderer;
}

export interface PluginContextDeps {
  readonly info: InstalledPluginInfo;
  readonly hostVersion: string;
  readonly registerSlot: (pluginId: string, slotId: PluginSlotId, renderer: PluginSlotRenderer) => () => void;
  readonly registerView: (pluginId: string, viewId: string, renderer: PluginViewRenderer) => () => void;
  readonly openView: (pluginId: string, viewId: string) => void;
  readonly showNotice: (message: string, level: PluginNoticeLevel) => void;
  readonly getSettings: (pluginId: string) => Promise<Record<string, unknown>>;
  readonly setSettings: (pluginId: string, patch: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly subscribeSettings: (pluginId: string, cb: (settings: Record<string, unknown>) => void) => () => void;
  readonly getThemeMode: () => ThemeState;
  readonly applyThemeTokens: (ownerId: string, tokens: ThemeTokenMap) => string[];
  readonly clearThemeTokens: (ownerId: string) => void;
  readonly setMotionLevel: (level: MotionLevel) => void;
  readonly subscribeTheme: (cb: (state: ThemeState) => void) => () => void;
  readonly subscribeEvent: (event: string, cb: (payload: unknown) => void) => () => void;
  readonly provideService: (pluginId: string, name: string, impl: unknown) => () => void;
  readonly useService: (name: string) => unknown;
  readonly invokeCapability: (
    pluginId: string,
    capability: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly registerCleanup: (fn: () => void) => void;
}

export interface PluginPackagePreview {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly apiVersion: number;
  readonly minHostVersion?: string | null;
  readonly description?: string | null;
  readonly category?: string | null;
  readonly permissions: readonly string[];
  readonly trusted: boolean;
  readonly alreadyInstalled: boolean;
  readonly installedVersion?: string | null;
}

export interface RegistryReleaseEntry {
  readonly version: string;
  readonly apiVersion: number;
  readonly minHostVersion?: string | null;
  readonly permissions: readonly string[];
  readonly assetName: string;
  readonly url: string;
  readonly sha256: string;
  readonly size: number;
  readonly signature?: string | null;
  readonly publishedAt: string;
  readonly notes: string;
}

export interface ResolvedRegistryPlugin {
  readonly id: string;
  readonly name: string;
  readonly description?: string | null;
  readonly category?: string | null;
  readonly publisher?: string | null;
  readonly apiVersion: number;
  readonly permissions: readonly string[];
  readonly latest: string;
  readonly compatibleRelease?: RegistryReleaseEntry | null;
  readonly releases: readonly RegistryReleaseEntry[];
}

export interface PluginRegistryFetchResult {
  readonly registryUrl: string;
  readonly fetchedFrom: string;
  readonly fromCache: boolean;
  readonly staleError?: string | null;
  readonly schemaVersion: number;
  readonly updatedAt: string;
  readonly hostVersion: string;
  readonly plugins: readonly ResolvedRegistryPlugin[];
}

export interface RemotePluginInstallRequest {
  readonly url: string;
  readonly expectedId?: string | null;
  readonly expectedVersion?: string | null;
  readonly expectedSha256?: string | null;
  readonly signature?: string | null;
  readonly requireTrusted?: boolean;
  readonly grantedPermissions?: readonly string[] | null;
}

export interface PluginBackendBridge {
  list(): Promise<InstalledPluginInfo[]>;
  inspectPackage?(packagePath: string): Promise<PluginPackagePreview>;
  installPackage(
    packagePath: string,
    grantedPermissions?: readonly string[],
  ): Promise<InstalledPluginInfo>;
  setGrantedPermissions?(
    pluginId: string,
    grantedPermissions: readonly string[],
  ): Promise<InstalledPluginInfo>;
  getRegistryUrl?(): Promise<string>;
  setRegistryUrl?(registryUrl: string | null): Promise<string>;
  fetchRegistry?(registryUrl?: string | null): Promise<PluginRegistryFetchResult>;
  installRemote?(request: RemotePluginInstallRequest): Promise<InstalledPluginInfo>;
  devMount(dirPath: string): Promise<InstalledPluginInfo>;
  devUnmount(pluginId: string): Promise<void>;
  enable(pluginId: string): Promise<InstalledPluginInfo>;
  disable(pluginId: string): Promise<InstalledPluginInfo>;
  uninstall(pluginId: string): Promise<void>;
  purge(pluginId: string): Promise<void>;
  getSettings(pluginId: string): Promise<Record<string, unknown>>;
  setSettings(pluginId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>>;
  invokeCapability(
    pluginId: string,
    capability: string,
    params: Record<string, unknown>,
  ): Promise<unknown>;
}

export interface PluginThemeBridge {
  getMode(): ThemeState;
  applyTokens(ownerId: string, tokens: ThemeTokenMap): string[];
  clearTokens(ownerId: string): void;
  setMotionLevel(level: MotionLevel): void;
  subscribe(cb: (state: ThemeState) => void): () => void;
}

export interface PluginEventBusLike {
  subscribe(event: string, cb: (payload: unknown) => void): () => void;
  emit(event: string, payload: unknown): void;
}

export interface LoadedPluginModuleLike {
  default?: Partial<PluginModule>;
  activate?: PluginModule["activate"];
  deactivate?: PluginModule["deactivate"];
}

export interface PluginHostEngineDeps {
  readonly hostVersion: string;
  readonly backend: PluginBackendBridge;
  readonly theme: PluginThemeBridge;
  readonly events: PluginEventBusLike;
  readonly createContext: (deps: PluginContextDeps) => PluginContext;
  readonly loadModule: (url: string) => Promise<LoadedPluginModuleLike>;
  readonly onNotice?: (message: string, level: PluginNoticeLevel) => void;
  readonly onOpenView?: (viewKey: string) => void;
  readonly deactivateTimeoutMs?: number;
}
