/**
 * Antigravity Desktop — Canonical Plugin API 4 Contract
 *
 * This file is the single source of truth for desktop plugins running inside
 * Antigravity Desktop Plugin Host v1. Plugins must rely only on these public
 * interfaces and must never reach into host internals or raw Tauri APIs.
 */

export type PluginApiVersion = 4;

export type CleanupFn = () => void;

export interface Disposable {
  dispose(): void;
}

export type PluginSlotId =
  | "wallpaper"
  | "sidebar.section"
  | "composer.status"
  | "settings.panel";

export type PluginNoticeLevel = "info" | "success" | "warn" | "error";

export type ResolvedTheme = "dark" | "light";

export type MotionLevel = "full" | "reduced";

export interface ThemeState {
  readonly resolved: ResolvedTheme;
  readonly motionLevel: MotionLevel;
}

export type ThemeTokenMap = Record<string, string>;

export interface SlotMountContext {
  readonly pluginId: string;
  readonly onCleanup: (fn: CleanupFn) => void;
}

export interface PluginSlotRenderer {
  readonly order?: number;
  mount(container: HTMLElement, slotCtx: SlotMountContext): void | CleanupFn | Promise<void | CleanupFn>;
}

export interface PluginViewRenderer {
  readonly title: string;
  readonly icon?: string;
  mount(container: HTMLElement, slotCtx: SlotMountContext): void | CleanupFn | Promise<void | CleanupFn>;
}

export type PluginSettingsSchemaPropertyType = "boolean" | "number" | "integer" | "string";

export interface PluginSettingsSchemaProperty {
  readonly type: PluginSettingsSchemaPropertyType;
  readonly title?: string;
  readonly description?: string;
  readonly default?: unknown;
  readonly enum?: readonly (string | number)[];
  readonly enumLabels?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly step?: number;
  readonly placeholder?: string;
}

export interface PluginSettingsSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, PluginSettingsSchemaProperty>>;
}

export interface PluginManifestViewContribution {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
}

export interface PluginManifestContributes {
  readonly views?: readonly PluginManifestViewContribution[];
  readonly slots?: readonly PluginSlotId[];
  readonly settingsSchema?: PluginSettingsSchema;
  readonly [key: string]: unknown;
}

export interface PluginManifest {
  readonly apiVersion: PluginApiVersion;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly minHostVersion?: string;
  readonly description?: string;
  readonly category?: string;
  readonly entry: {
    readonly frontend: string;
  };
  readonly permissions?: readonly string[];
  readonly contributes?: PluginManifestContributes;
  readonly trust?: Readonly<Record<string, unknown>>;
}

export type PluginSource = "installed" | "dev";

export type PluginStatus = "enabled" | "disabled" | "uninstalled";

export interface InstalledPluginInfo {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly apiVersion: number;
  readonly minHostVersion?: string | null;
  readonly description?: string | null;
  readonly category?: string | null;
  readonly source: PluginSource;
  readonly trusted: boolean;
  readonly status: PluginStatus;
  readonly rootPath: string;
  readonly baseUrl: string;
  readonly entryFrontend: string;
  readonly permissions: readonly string[];
  readonly grantedPermissions: readonly string[];
  readonly contributes?: PluginManifestContributes | null;
  readonly manifestError?: string | null;
}

export interface PluginUiApi {
  registerSlot(slotId: PluginSlotId, renderer: PluginSlotRenderer): Disposable;
  registerView(viewId: string, renderer: PluginViewRenderer): Disposable;
  openView(viewId: string): void;
  showNotice(message: string, level?: PluginNoticeLevel): void;
}

export interface PluginSettingsApi {
  getAll<T extends Record<string, unknown> = Record<string, unknown>>(): Promise<T>;
  set<T extends Record<string, unknown> = Record<string, unknown>>(
    patch: Record<string, unknown>,
  ): Promise<T>;
  onChange(cb: (settings: Record<string, unknown>) => void): Disposable;
}

export interface PluginThemeApi {
  getMode(): ThemeState;
  /**
   * Applies allowlisted CSS custom properties scoped to this plugin.
   * Requires the `"theme.tokens"` permission in `plugin.json`.
   */
  applyTokens(tokens: ThemeTokenMap): Disposable;
  setMotionLevel(level: MotionLevel): void;
  onChange(cb: (state: ThemeState) => void): Disposable;
}

export interface PluginEventsApi {
  subscribe(event: string, cb: (payload: unknown) => void): Disposable;
}

export interface PluginServicesApi {
  provide<T = unknown>(name: string, impl: T): Disposable;
  use<T = unknown>(name: string): T | undefined;
}

export interface StoragePluginGetResult<T = unknown> {
  readonly key: string;
  readonly value: T | null;
  readonly exists: boolean;
}

export interface StoragePluginSetResult {
  readonly ok: boolean;
  readonly key: string;
}

export interface StoragePluginDeleteResult {
  readonly ok: boolean;
  readonly key: string;
  readonly deleted: boolean;
}

export interface StoragePluginListResult {
  readonly keys: readonly string[];
}

export interface SanitizedHostInfo {
  readonly alias: string;
  readonly label: string;
  readonly kind: string;
  readonly hostname?: string | null;
  readonly port?: number | null;
}

export interface TelemetryDayBucket {
  readonly date: string;
  readonly requests: number;
  readonly tokens: number;
}

export interface TelemetryReadSummary {
  readonly cached: boolean;
  readonly totalRequests: number;
  readonly totalErrors: number;
  readonly days: readonly TelemetryDayBucket[];
  readonly activeStreams: number;
  readonly connectedHostCount: number;
  readonly updatedAtMs: number;
}

export interface PluginBridgeApi {
  call<T = unknown>(capability: string, params?: Record<string, unknown>): Promise<T>;
}

/**
 * Narrow, frozen capability context handed to a plugin's `activate(ctx)`.
 * Never exposes raw Tauri `invoke` or host internal reactive signals.
 */
export interface PluginContext {
  readonly apiVersion: PluginApiVersion;
  readonly pluginId: string;
  readonly hostVersion: string;
  assetUrl(relPath: string): string;
  readonly ui: PluginUiApi;
  readonly settings: PluginSettingsApi;
  readonly theme: PluginThemeApi;
  readonly events: PluginEventsApi;
  readonly services: PluginServicesApi;
  readonly bridge: PluginBridgeApi;
  onCleanup(fn: CleanupFn | Disposable): void;
}

export interface PluginModule {
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

export default PluginModule;
