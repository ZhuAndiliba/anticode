import { listen } from "@tauri-apps/api/event";
import { Channel, invoke, localInvoke, remoteSession } from "../lib/backend";
import { macDragRegion } from "../lib/platform";
import {
  AlertTriangle,
  AppWindow,
  ArrowLeft,
  Bell,
  Box,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Flame,
  FolderInput,
  FolderOpen,
  Globe,
  HardDrive,
  Keyboard,
  KeyRound,
  Layers,
  LogIn,
  LogOut,
  MessageSquare,
  Monitor,
  Palette,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  ShieldCheck,
  Sliders,
  Smartphone,
  Stethoscope,
  Trash2,
  Unplug,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore } from "solid-js/store";
import { Portal } from "solid-js/web";
import { commonText, messages as t } from "../locales/zh-CN";
import { normalizeApprovalPolicy } from "../lib/conversationApproval";
import { normalizeReplySuggestionSource } from "../lib/replySuggestions";
import {
  authMethodLabel,
  dataDirNameForMode,
  effectiveAppDataDir,
  effectiveDataDirMode,
  formatBytes,
  hostEndpointSummary,
  hostKindLabel,
  isSharedDataDirMode,
  normalizeUpdateChannel,
  type AppSettings,
  type DataDirMode,
  type Host,
  type HostSessionState,
  type KnownHostRecord,
  type LsInstallProgress,
  type LsProxyConfig,
  type LsProxyMode,
  type LsReleaseItem,
  type LsStatus,
  type OfficialConflict,
  type TargetKind,
  type UserQuotaSummary,
} from "../types";
import {
  AppUpdater,
  currentLocalUpdateChannel,
  isAppUpdaterInstalling,
  isSavingUpdateChannel,
  switchLocalUpdateChannel,
} from "./AppUpdater";
import type { ComposerModel } from "./ChatComposer";
import { askConfirm } from "./ConfirmDialog";
import { CustomSelect } from "./CustomSelect";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import { OfficialConflictGuide } from "./OfficialConflictGuide";
import { SettingsEditorTerminalCards } from "./SettingsEditorTerminalCards";
import { SettingsExtensionsTab, type SettingsExtensionsFocus } from "./SettingsExtensionsTab";
export type { SettingsExtensionsFocus };
import { SettingsMobileLinkTab } from "./SettingsMobileLinkTab";
import { SettingsNotificationsTab } from "./SettingsNotificationsTab";
import { SettingsPluginsTab } from "./SettingsPluginsTab";
import { SettingsRemoteWorkspaceTab } from "./SettingsRemoteWorkspaceTab";
import { SettingsShortcutsDataTab } from "./SettingsShortcutsDataTab";
import { BrowserRuntimeSetupCard } from "./BrowserRuntimeSetupCard";
import { pluginHost } from "../plugins/host";
import { SlotHost } from "../plugins/SlotHost";
import {
  selectAppearanceSettingsPlugins,
  selectInactiveAppearancePlugins,
} from "../lib/appearancePlugins";
import { ThemeToggle } from "./ThemeToggle";
import { Button, Badge, Field, ICON_SIZE, Input } from "./ui";
import { detectHostPlatform } from "../lib/hotkeys";
import {
  formatBrowserPlatformLabel,
  normalizeBrowserEngineMode,
  normalizeBrowserMirrorMode,
  platformBrowserExecutablePlaceholder,
  validateCustomBrowserPathDraft,
  validateCustomMirrorBase,
  validateDownloadProxy,
  type BrowserMirrorMode,
} from "../lib/browserRuntimeView";
import type {
  BrowserEngineChangedEvent,
  BrowserEngineMode,
  BrowserEngineStatus,
  BrowserRuntimeStatus,
} from "../types";
import "./SettingsView.css";
import { browserPanelText as browserZh, settingsViewText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import { isCompositionKey } from "../lib/composerKeyboard";
import { hostKey } from "../lib/hostKey";
import {
  CUSTOM_RESPONSE_LANGUAGE_VALUE,
  MAX_RESPONSE_LANGUAGE_LENGTH,
  isPresetResponseLanguage,
  resolveResponseLanguageSelection,
  sanitizeResponseLanguage,
} from "../lib/responseLanguage";
import {
  buildUnifiedLsVersions,
  formatInstalledDisplayName,
  formatLsVersion,
  isDataDirModePendingReconnect,
  lsSourceLabel,
  needsLocalLsSetup,
  resolveImportedMatchedVersion,
} from "../lib/lsVersionView";
import {
  hostLsProxyConfig,
  isLoopbackProxyUrl,
  isLsProxyPendingRestart,
  normalizeNoProxyList,
  validateLsProxyUrl,
} from "../lib/lsProxyView";
import { isNativeDialogAvailable, pickLocalFile } from "../lib/nativeDialog";
import {
  captureOverlayTrigger,
  isTopmostModal,
  restoreOverlayFocus,
  trapOverlayTab,
  type FocusTarget,
} from "../lib/overlayFocus";


export type ExtendedAppSettings = AppSettings;

export type SettingsTab =
  | "clients"
  | "ssh"
  | "workflow"
  | "notifications"
  | "appearance"
  | "extensions"
  | "plugins"
  | "mobile_link"
  | "remote_workspace"
  | "browser"
  | "diagnostics"
  | "desktop_update"
  | "shortcuts_data";
type ClientFilter = "all" | TargetKind;

type SettingsSearchItem = {
  id: string;
  tab: SettingsTab;
  title: string;
  keywords: string;
};

const SETTINGS_SEARCH_INDEX: readonly SettingsSearchItem[] = [
  { id: "clients", tab: "clients", title: zh.settingsSearchIndexTitle, keywords: zh.settingsSearchIndexKeywords },
  { id: "clients-startup", tab: "clients", title: zh.settingsSearchIndexTitle5, keywords: zh.settingsSearchIndexKeywords5 },
  { id: "ssh", tab: "ssh", title: zh.settingsSearchIndexTitle2, keywords: zh.settingsSearchIndexKeywords2 },
  { id: "workflow-chat", tab: "workflow", title: zh.settingsSearchIndexTitle3, keywords: zh.settingsSearchIndexKeywords3 },
  { id: "workflow-cache", tab: "workflow", title: zh.settingsSearchIndexTitle7, keywords: zh.settingsSearchIndexKeywords7 },
  { id: "notifications", tab: "notifications", title: zh.settingsSearchIndexTitleNotifications, keywords: zh.settingsSearchIndexKeywordsNotifications },
  { id: "appearance-theme", tab: "appearance", title: zh.settingsSearchIndexTitle4, keywords: zh.settingsSearchIndexKeywords4 },
  { id: "appearance-extensions", tab: "appearance", title: zh.settingsSearchIndexTitleAppearancePlugins, keywords: zh.settingsSearchIndexKeywordsAppearancePlugins },
  { id: "appearance-code-font", tab: "appearance", title: zh.settingsSearchIndexTitleCodeFont, keywords: zh.settingsSearchIndexKeywordsCodeFont },
  { id: "appearance-terminal", tab: "appearance", title: zh.settingsSearchIndexTitleTerminal, keywords: zh.settingsSearchIndexKeywordsTerminal },
  { id: "ext-mcp", tab: "extensions", title: zh.settingsSearchIndexTitle9, keywords: zh.settingsSearchIndexKeywords9 },
  { id: "ext-rules", tab: "extensions", title: "Rules / Skills / Workflows / GEMINI.md", keywords: zh.settingsSearchIndexKeywords10 },
  { id: "desktop-plugins", tab: "plugins", title: zh.settingsSearchIndexTitlePlugins, keywords: zh.settingsSearchIndexKeywordsPlugins },
  { id: "mobile-link", tab: "mobile_link", title: zh.settingsSearchIndexTitleMobileLink, keywords: zh.settingsSearchIndexKeywordsMobileLink },
  { id: "remote-workspace", tab: "remote_workspace", title: zh.settingsSearchIndexTitleRemoteWorkspace, keywords: zh.settingsSearchIndexKeywordsRemoteWorkspace },
  { id: "browser-settings", tab: "browser", title: zh.settingsSearchIndexTitleBrowser, keywords: zh.settingsSearchIndexKeywordsBrowser },
  { id: "diagnostics", tab: "diagnostics", title: zh.settingsSearchIndexTitleDiagnostics, keywords: zh.settingsSearchIndexKeywordsDiagnostics },
  { id: "desktop-editor", tab: "desktop_update", title: zh.settingsSearchIndexTitle6, keywords: zh.settingsSearchIndexKeywords6 },
  { id: "desktop-hidden", tab: "desktop_update", title: zh.settingsSearchIndexTitle8, keywords: zh.settingsSearchIndexKeywords8 },
  { id: "shortcuts", tab: "shortcuts_data", title: zh.settingsSearchIndexTitle10, keywords: zh.settingsSearchIndexKeywords11 },
  { id: "data-export", tab: "shortcuts_data", title: zh.settingsSearchIndexTitle11, keywords: zh.settingsSearchIndexKeywords12 },
];

const SEND_SHORTCUT_OPTIONS = [
  { value: "enter", label: zh.sendShortcutOptionsLabel, description: zh.sendShortcutOptionsDescription },
  { value: "ctrl_enter", label: zh.sendShortcutOptionsLabel2, description: zh.sendShortcutOptionsDescription2 },
] as const;

const DEFAULT_EFFORT_OPTIONS = [
  { value: "", label: zh.defaultEffortOptionsLabel },
  { value: "low", label: zh.defaultEffortOptionsLabel2 },
  { value: "medium", label: zh.defaultEffortOptionsLabel3 },
  { value: "high", label: zh.defaultEffortOptionsLabel4 },
  { value: "xhigh", label: zh.defaultEffortOptionsLabel5 },
] as const;

const RESPONSE_LANGUAGE_OPTIONS = [
  {
    value: "",
    label: zh.responseLanguageAutoLabel,
    description: zh.responseLanguageAutoDesc,
  },
  {
    value: "Simplified Chinese (简体中文)",
    label: zh.responseLanguageZhCnLabel,
    description: zh.responseLanguageZhCnDesc,
  },
  {
    value: "Traditional Chinese - Taiwan (繁體中文 - 台灣)",
    label: zh.responseLanguageZhTwLabel,
    description: zh.responseLanguageZhTwDesc,
  },
  {
    value: "English (United States)",
    label: zh.responseLanguageEnUsLabel,
    description: zh.responseLanguageEnUsDesc,
  },
  {
    value: CUSTOM_RESPONSE_LANGUAGE_VALUE,
    label: zh.responseLanguageCustomLabel,
    description: zh.responseLanguageCustomDesc,
  },
] as const;

const APPROVAL_POLICY_OPTIONS = [
  { value: "ask", label: zh.approvalPolicyOptionsLabel, description: zh.approvalPolicyOptionsDescription },
  { value: "auto_safe", label: zh.approvalPolicyOptionsLabel2, description: zh.approvalPolicyOptionsDescription2 },
  { value: "auto_all", label: zh.approvalPolicyOptionsLabel3, description: zh.approvalPolicyOptionsDescription3 },
] as const;

const REPLY_SUGGESTION_SOURCE_OPTIONS = [
  {
    value: "auto",
    label: zh.replySuggestionSourceAutoLabel,
    description: zh.replySuggestionSourceAutoDesc,
  },
  {
    value: "builtin",
    label: zh.replySuggestionSourceBuiltinLabel,
    description: zh.replySuggestionSourceBuiltinDesc,
  },
  {
    value: "native",
    label: zh.replySuggestionSourceNativeLabel,
    description: zh.replySuggestionSourceNativeDesc,
  },
] as const;

const UPDATE_CHANNEL_OPTIONS = [
  {
    value: "stable",
    label: zh.updateChannelStableLabel,
    description: zh.updateChannelStableDesc,
  },
  {
    value: "dev",
    label: zh.updateChannelDevLabel,
    description: zh.updateChannelDevDesc,
  },
] as const;

const PASTE_COLLAPSE_PRESETS = [
  { label: commonText.close, value: 0 },
  { label: zh.pasteCollapsePresetsLabel2, value: 600 },
  { label: zh.pasteCollapsePresetsLabel3, value: 1200 },
  { label: zh.pasteCollapsePresetsLabel4, value: 2000 },
] as const;

const EXTERNAL_EDITOR_OPTIONS = [
  {
    value: "auto",
    label: zh.externalEditorOptionsLabel,
    description: zh.externalEditorOptionsDescription,
  },
  { value: "cursor", label: "Cursor", description: zh.externalEditorOptionsDescription2 },
  { value: "vscode", label: "VS Code", description: zh.externalEditorOptionsDescription3 },
  { value: "zed", label: "Zed", description: zh.externalEditorOptionsDescription4 },
  { value: "windsurf", label: "Windsurf", description: zh.externalEditorOptionsDescription5 },
] as const;

const AUTO_COMPACT_PRESETS = [
  { label: commonText.close, value: 0 },
  { label: "256K", value: 256_000 },
  { label: "512K", value: 512_000 },
  { label: "1M", value: 1_000_000 },
] as const;

const STALL_HINT_PRESETS = [
  { label: commonText.close, value: 0 },
  { label: zh.stallHintPresetsLabel, value: 3 },
  { label: zh.stallHintPresetsLabel2, value: 5 },
  { label: zh.stallHintPresetsLabel3, value: 10 },
] as const;

type TestState = {
  busy?: boolean;
  ok?: boolean;
  message?: string;
};

const stageLabel = (stage: LsInstallProgress["stage"]): string => {
  switch (stage) {
    case "probing":
      return zh.stageLabel;
    case "downloading":
      return zh.stageLabel2;
    case "extracting":
      return zh.stageLabel3;
    case "verifying":
      return zh.stageLabel4;
    case "activating":
      return zh.stageLabel5;
    case "done":
      return zh.stageLabel6;
  }
};

const formatPlatformFriendly = (platform?: string | null): string => {
  const p = (platform ?? "").trim().toLowerCase();
  switch (p) {
    case "windows/x86_64":
      return "Windows x64";
    case "windows/arm64":
      return "Windows ARM64";
    case "linux/x86_64":
      return "Linux x64";
    case "linux/arm64":
      return "Linux ARM64";
    case "darwin/arm64":
      return "macOS Apple Silicon";
    case "darwin/x86_64":
      return "macOS Intel";
    default:
      return platform || commonText.unknown;
  }
};

function isActivationDeferredByActiveTask(err: unknown): boolean {
  const msg = String(err ?? "").toLowerCase();
  return (
    msg.includes("wait for the current chat") ||
    msg.includes("file operation to finish") ||
    msg.includes("wait for host startup") ||
    msg.includes("sign-in is still pending")
  );
}

export function HostKindIcon(props: { kind: TargetKind; size?: number }) {
  const size = () => props.size ?? ICON_SIZE.sm;
  return (
    <Show
      when={props.kind === "local"}
      fallback={
        <Show when={props.kind === "wsl"} fallback={<Server size={size()} />}>
          <Box size={size()} />
        </Show>
      }
    >
      <Monitor size={size()} />
    </Show>
  );
}

export type SettingsViewProps = {
  hosts: Host[];
  settings: ExtendedAppSettings;
  sessions: Record<string, HostSessionState>;
  activeHost?: string;
  availableModels?: readonly ComposerModel[];
  initialLsHost?: string;
  initialTab?: SettingsTab;
  extensionsFocus?: SettingsExtensionsFocus | null;
  onConsumeExtensionsFocus?: (nonce: number) => void;
  onBack: () => void;
  onOpenWorkspace: (alias: string) => void;
  onConnect: (alias: string, options?: { isolated?: boolean }) => Promise<void>;
  onDisconnect: (alias: string) => Promise<void>;
  onStopConflict: (alias: string, conflict: OfficialConflict) => Promise<void>;
  onSetHostMode: (alias: string, mode: DataDirMode | "default", connectNow?: boolean) => Promise<void>;
  onSetHostProxy?: (alias: string, config: LsProxyConfig) => Promise<void>;
  stoppingConflictHost?: string;
  onRefreshHosts: () => Promise<void>;
  onAddSshHost: () => void;
  onEditSshHost: (host: Host) => void;
  onDeletedHost: (alias: string) => Promise<void>;
  onSettingsSaved: (settings: ExtendedAppSettings) => void;
  onClearComposerDrafts: () => Promise<void>;
  runWithHostKeyRetry: <T>(action: () => Promise<T>) => Promise<T>;
  onUnhideProject?: (host: string, projectPath: string) => Promise<void> | void;
  quotaForHost?: (alias: string) => UserQuotaSummary | null;
  onAccountLogin?: (alias: string) => void;
  onAccountLogout?: (alias: string) => Promise<void> | void;
  accountBusyHost?: string | null;
  onRemoteConnectionChanged?: (connected: boolean) => void;
  onReconnectHost?: (alias: string) => Promise<void>;
  onLsVersionActivated?: (alias: string, version?: string) => void;
  activeStreamCount?: number;
  onOpenConversation?: (host: string, cascadeId: string) => void | Promise<void>;
  onLsRestarted?: (host: string) => void | Promise<void>;
  diagnosticsErrorCount?: number;
};

export function SettingsView(props: SettingsViewProps) {
  const [activeTab, setActiveTab] = createSignal<SettingsTab>(props.initialTab ?? "clients");
  createEffect(() => {
    if (props.initialTab) {
      setActiveTab(props.initialTab);
    }
  });
  const [mobileConnectedCount, setMobileConnectedCount] = createSignal(0);
  const [settingsSearch, setSettingsSearch] = createSignal("");
  createEffect(() => {
    const focus = props.extensionsFocus;
    if (focus?.nonce) {
      setActiveTab("extensions");
      setSettingsSearch("");
    }
  });
  const [filter, setFilter] = createSignal<ClientFilter>("all");
  const [banner, setBanner] = createSignal<{
    kind: "info" | "success" | "error";
    text: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);
  const [reconnectingHost, setReconnectingHost] = createSignal<string | null>(null);
  const [restartingProxyHost, setRestartingProxyHost] = createSignal<string | null>(null);
  const [proxyDrafts, setProxyDrafts] = createStore<
    Record<
      string,
      {
        mode?: LsProxyMode;
        url?: string;
        noProxy?: string;
        advancedOpen?: boolean;
        saving?: boolean;
        error?: string;
      }
    >
  >({});
  const [diagHostAlias, setDiagHostAlias] = createSignal(
    props.activeHost || props.hosts[0]?.alias || "local",
  );

  onMount(() => {
    void invoke<{ connectedPhones?: unknown[] }>("mobile_link_status")
      .then((res) => {
        if (Array.isArray(res?.connectedPhones)) {
          setMobileConnectedCount(res.connectedPhones.length);
        }
      })
      .catch(() => {});
  });

  const searchMatches = createMemo(() => {
    const q = settingsSearch().trim().toLowerCase();
    if (!q) return [];
    return SETTINGS_SEARCH_INDEX.filter(
      (item) =>
        item.title.toLowerCase().includes(q) || item.keywords.toLowerCase().includes(q),
    );
  });

  const appearancePlugins = createMemo(() => {
    pluginHost.slotsVersion();
    return selectAppearanceSettingsPlugins(
      pluginHost.plugins(),
      pluginHost.getSlotEntries("settings.panel"),
    );
  });

  const inactiveAppearancePlugins = createMemo(() =>
    selectInactiveAppearancePlugins(pluginHost.plugins(), appearancePlugins()),
  );

  const defaultModelOptions = createMemo(() => {
    const base = [{ value: "", label: zh.baseLabel }];
    const seen = new Set<string>();
    for (const m of props.availableModels ?? []) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      base.push({ value: m.id, label: m.label || m.id });
    }
    const saved = props.settings.defaultModel?.trim();
    if (saved && !seen.has(saved)) {
      base.push({ value: saved, label: zh.defaultModelOptionsLabel(saved) });
    }
    return base;
  });

  // Client scan & official releases fetch
  const [scanning, setScanning] = createSignal(false);
  const [fetchingReleases, setFetchingReleases] = createSignal(false);
  const [officialReleases, setOfficialReleases] = createSignal<LsReleaseItem[]>([]);

  // Per-host test results & deletion busy
  const [testStates, setTestStates] = createStore<Record<string, TestState>>({});
  const [deletingAlias, setDeletingAlias] = createSignal<string | null>(null);

  // LS management state
  const [lsHostAlias, setLsHostAlias] = createSignal<string>(props.initialLsHost ?? "");
  const [lsStatuses, setLsStatuses] = createStore<Record<string, LsStatus | undefined>>({});
  const [lsLoading, setLsLoading] = createStore<Record<string, boolean>>({});
  const [lsError, setLsError] = createStore<Record<string, string | undefined>>({});
  const [lsNotice, setLsNotice] = createStore<Record<string, { kind: "info" | "success"; text: string } | undefined>>({});
  const [lsActionBusy, setLsActionBusy] = createStore<Record<string, string | undefined>>({});
  const [installProgress, setInstallProgress] = createStore<Record<string, LsInstallProgress | undefined>>({});
  const [customPathOpen, setCustomPathOpen] = createSignal(false);
  const [customPathDraft, setCustomPathDraft] = createSignal("");
  const [browsingLsPath, setBrowsingLsPath] = createSignal(false);
  const nativeDialogAvailable = isNativeDialogAvailable();
  let lsBrowseToken = 0;
  let customLsInputRef: HTMLInputElement | undefined;
  let customLsBrowseBtnRef: HTMLButtonElement | undefined;
  const [moreReleasesOpen, setMoreReleasesOpen] = createSignal(false);
  const [showAllOtherReleases, setShowAllOtherReleases] = createSignal(false);
  const [officialImportOpen, setOfficialImportOpen] = createSignal(false);
  const [officialImportTouched, setOfficialImportTouched] = createSignal(false);
  const lsInFlight = new Set<string>();
  const lsPreloadAttempted = new Set<string>();
  let lsPanelRef: HTMLDivElement | undefined;
  let lsTrigger: FocusTarget | null = null;
  const lsOpen = createMemo(() => Boolean(lsHostAlias()));
  createEffect(() => {
    lsHostAlias();
    lsBrowseToken++;
    setBrowsingLsPath(false);
  });
  createEffect(() => {
    if (!lsOpen()) return;
    lsTrigger = captureOverlayTrigger(lsTrigger, lsPanelRef);
    queueMicrotask(() => {
      if (lsOpen() && lsPanelRef && !lsPanelRef.contains(document.activeElement) && isTopmostModal(lsPanelRef)) {
        restoreOverlayFocus(lsPanelRef);
      }
    });
    onCleanup(() => {
      queueMicrotask(() => {
        if (!lsOpen()) {
          const trigger = lsTrigger;
          lsTrigger = null;
          restoreOverlayFocus(trigger);
        }
      });
    });
  });

  // SSH keys & known hosts state
  const [publicKey, setPublicKey] = createSignal("");
  const [keyLoading, setKeyLoading] = createSignal(false);
  const [keyCopied, setKeyCopied] = createSignal(false);
  const [regenerating, setRegenerating] = createSignal(false);
  const [knownHosts, setKnownHosts] = createSignal<KnownHostRecord[]>([]);
  const [knownLoading, setKnownLoading] = createSignal(false);
  const [removingEndpoint, setRemovingEndpoint] = createSignal<string | null>(null);
  const [sshTabError, setSshTabError] = createSignal("");

  // General settings state
  const [savingSettings, setSavingSettings] = createSignal(false);
  const [settingsSavedHint, setSettingsSavedHint] = createSignal("");
  const [settingsError, setSettingsError] = createSignal("");
  const [compactDraftK, setCompactDraftK] = createSignal("");
  const [stallDraftMin, setStallDraftMin] = createSignal("");
  const [customResponseLangOpen, setCustomResponseLangOpen] = createSignal(false);
  const [customResponseLangDraft, setCustomResponseLangDraft] = createSignal("");
  let customResponseLangInputRef: HTMLInputElement | undefined;

  // Built-in browser engine, Chrome runtime, custom executable path & cache maintenance
  const [browserEngineStatus, setBrowserEngineStatus] = createSignal<BrowserEngineStatus | null>(null);
  const [browserStatus, setBrowserStatus] = createSignal<BrowserRuntimeStatus | null>(null);
  const [browserProbing, setBrowserProbing] = createSignal(false);
  const [browserRuntimeErr, setBrowserRuntimeErr] = createSignal<string | null>(null);
  const [browserPathDraft, setBrowserPathDraft] = createSignal(
    props.settings.browserCustomExecutablePath ?? "",
  );
  const [browserMirrorDraft, setBrowserMirrorDraft] = createSignal<BrowserMirrorMode>(
    normalizeBrowserMirrorMode(props.settings.browserMirrorMode),
  );
  const [browserCustomMirrorDraft, setBrowserCustomMirrorDraft] = createSignal(
    props.settings.browserCustomMirrorBase ?? "",
  );
  const [browserDownloadProxyDraft, setBrowserDownloadProxyDraft] = createSignal(
    props.settings.browserDownloadProxy ?? "",
  );
  const [browserMirrorFoldOpen, setBrowserMirrorFoldOpen] = createSignal(false);
  const [browserBusy, setBrowserBusy] = createSignal<
    "engine" | "save" | "browse" | "mirror" | "cache" | "reset" | "recheck" | null
  >(null);
  const [browserEngineFeedback, setBrowserEngineFeedback] = createSignal<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const [browserPathErr, setBrowserPathErr] = createSignal("");
  const [browserPathNotice, setBrowserPathNotice] = createSignal("");
  const [browserDataErr, setBrowserDataErr] = createSignal("");
  const [browserDataNotice, setBrowserDataNotice] = createSignal("");
  const hostPlatform = detectHostPlatform();

  const effectiveBrowserEngineMode = createMemo<BrowserEngineMode>(() => {
    const st = browserEngineStatus();
    if (st) return st.mode;
    return normalizeBrowserEngineMode(props.settings.browserEngineMode);
  });

  const browserMirrorValidation = createMemo(() =>
    validateCustomMirrorBase(browserCustomMirrorDraft()),
  );
  const browserProxyValidation = createMemo(() =>
    validateDownloadProxy(browserDownloadProxyDraft()),
  );

  createEffect(() => {
    setBrowserPathDraft(props.settings.browserCustomExecutablePath ?? "");
    setBrowserMirrorDraft(normalizeBrowserMirrorMode(props.settings.browserMirrorMode));
    setBrowserCustomMirrorDraft(props.settings.browserCustomMirrorBase ?? "");
    setBrowserDownloadProxyDraft(props.settings.browserDownloadProxy ?? "");
  });

  async function refreshBrowserSettingsStatus() {
    setBrowserProbing(true);
    setBrowserRuntimeErr(null);
    const [engineRes, runtimeRes] = await Promise.allSettled([
      localInvoke<BrowserEngineStatus>("browser_engine_status"),
      invoke<BrowserRuntimeStatus>("browser_runtime_status"),
    ]);
    if (engineRes.status === "fulfilled") {
      setBrowserEngineStatus(engineRes.value);
    }
    if (runtimeRes.status === "fulfilled") {
      setBrowserStatus(runtimeRes.value);
    } else {
      setBrowserRuntimeErr(
        runtimeRes.reason instanceof Error ? runtimeRes.reason.message : String(runtimeRes.reason),
      );
    }
    setBrowserProbing(false);
  }

  createEffect(() => {
    if (activeTab() !== "browser") return;
    // Also re-probe when remote workspace connection changes while on the browser tab
    remoteSession();
    void refreshBrowserSettingsStatus();
  });

  createEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<BrowserEngineChangedEvent>("browser-engine-changed", (event) => {
      if (disposed || !event.payload) return;
      if (event.payload.status) {
        setBrowserEngineStatus(event.payload.status);
      } else {
        setBrowserEngineStatus((prev) =>
          prev ? { ...prev, mode: normalizeBrowserEngineMode(event.payload.mode) } : prev,
        );
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    onCleanup(() => {
      disposed = true;
      unlisten?.();
    });
  });

  async function handleSwitchBrowserEngine(nextMode: BrowserEngineMode) {
    if (browserBusy() || savingSettings()) return;
    if (nextMode === "native" && browserEngineStatus()?.nativeSupported === false) return;
    if (nextMode === effectiveBrowserEngineMode()) return;
    setBrowserBusy("engine");
    setBrowserEngineFeedback(null);
    try {
      const updated = await localInvoke<BrowserEngineStatus>("browser_engine_set", {
        mode: nextMode,
      });
      setBrowserEngineStatus(updated);
      await updateSettings({ browserEngineMode: updated.mode });
      setBrowserEngineFeedback({
        kind: "success",
        text: zh.browserEngineSwitched(updated.mode),
      });
    } catch (err) {
      setBrowserEngineFeedback({
        kind: "error",
        text: zh.browserEngineSwitchErr(err instanceof Error ? err.message : String(err)),
      });
    } finally {
      setBrowserBusy(null);
    }
  }

  async function handleSaveBrowserMirrorPrefs(patch?: {
    browserMirrorMode?: BrowserMirrorMode;
    browserCustomMirrorBase?: string;
    browserDownloadProxy?: string;
  }) {
    if (patch) {
      await updateSettings(patch);
      return;
    }
    if (browserBusy() || savingSettings()) return;
    const baseCheck = validateCustomMirrorBase(browserCustomMirrorDraft());
    const proxyCheck = validateDownloadProxy(browserDownloadProxyDraft());
    if (!baseCheck.valid || !proxyCheck.valid) return;
    setBrowserBusy("mirror");
    setBrowserPathErr("");
    setBrowserPathNotice("");
    try {
      await updateSettings({
        browserMirrorMode: browserMirrorDraft(),
        browserCustomMirrorBase: baseCheck.trimmed,
        browserDownloadProxy: proxyCheck.trimmed,
      });
      setBrowserPathNotice(zh.browserRuntimePrefsSaved);
    } catch (err) {
      setBrowserPathErr(
        zh.browserRuntimePrefsSaveErr(err instanceof Error ? err.message : String(err)),
      );
    } finally {
      setBrowserBusy(null);
    }
  }

  async function handleBrowseCustomBrowserPath() {
    if (!nativeDialogAvailable || remoteSession()?.connected || browserBusy()) return;
    setBrowserBusy("browse");
    setBrowserPathErr("");
    try {
      const picked = await pickLocalFile({
        title: zh.browserCustomPathBrowseTitle,
        defaultPath: browserPathDraft().trim() || undefined,
      });
      if (picked) {
        setBrowserPathDraft(picked);
      }
    } finally {
      setBrowserBusy(null);
    }
  }

  async function handleSaveCustomBrowserPath(nextPath: string | null) {
    if (browserBusy()) return;
    const raw = nextPath ?? "";
    const validation = validateCustomBrowserPathDraft(raw);
    if (!validation.valid) {
      setBrowserPathErr(zh.browserCustomPathRelativeErr);
      return;
    }
    setBrowserBusy("save");
    setBrowserPathErr("");
    setBrowserPathNotice("");
    try {
      const updatedStatus = await invoke<BrowserRuntimeStatus>("browser_runtime_set_custom_path", {
        path: validation.trimmed || null,
      });
      await updateSettings({ browserCustomExecutablePath: validation.trimmed });
      setBrowserStatus(updatedStatus);
      void localInvoke<BrowserEngineStatus>("browser_engine_status")
        .then((st) => setBrowserEngineStatus(st))
        .catch(() => {});
      setBrowserPathNotice(
        validation.trimmed ? zh.browserCustomPathSaved : zh.browserCustomPathCleared,
      );
    } catch (err) {
      setBrowserPathErr(zh.browserCustomPathSaveErr(err instanceof Error ? err.message : String(err)));
    } finally {
      setBrowserBusy(null);
    }
  }

  async function handleBrowserProfileClear(mode: "cache" | "all") {
    if (browserBusy()) return;
    if (mode === "all") {
      const ok = await askConfirm({
        title: zh.browserResetProfileConfirmTitle,
        message: zh.browserResetProfileConfirmMsg,
        confirmLabel: zh.browserResetProfileConfirmBtn,
        tone: "danger",
      });
      if (!ok) return;
    }
    setBrowserBusy(mode === "cache" ? "cache" : "reset");
    setBrowserDataErr("");
    setBrowserDataNotice("");
    try {
      await localInvoke("browser_profile_clear", { mode });
      if (remoteSession()?.connected) {
        await invoke("browser_profile_clear", { mode });
      }
      setBrowserDataNotice(
        mode === "cache" ? zh.browserClearCacheDone : zh.browserResetProfileDone,
      );
    } catch (err) {
      setBrowserDataErr(zh.browserProfileClearErr(err instanceof Error ? err.message : String(err)));
    } finally {
      setBrowserBusy(null);
    }
  }

  const responseLanguageSelection = createMemo(() =>
    resolveResponseLanguageSelection(props.settings.responseLanguage),
  );
  const showCustomResponseLangInput = createMemo(
    () => customResponseLangOpen() || responseLanguageSelection().isCustom,
  );
  const responseLanguageSelectValue = createMemo(() =>
    showCustomResponseLangInput()
      ? CUSTOM_RESPONSE_LANGUAGE_VALUE
      : responseLanguageSelection().selectValue,
  );

  createEffect(() => {
    const sel = responseLanguageSelection();
    if (sel.isCustom) {
      setCustomResponseLangDraft(sel.normalized);
    } else if (!customResponseLangOpen()) {
      setCustomResponseLangDraft("");
    }
  });

  createEffect(() => {
    const tokens = props.settings.autoCompactTokens ?? 0;
    setCompactDraftK(tokens > 0 ? String(Math.round(tokens / 1000)) : "0");
  });

  createEffect(() => {
    const mins = props.settings.stallHintMinutes ?? 5;
    setStallDraftMin(String(mins));
  });

  const hiddenProjectGroups = createMemo(() => {
    const map = props.settings.hiddenProjects ?? {};
    const hostLookup = new Map(props.hosts.map((h) => [h.alias, h]));
    return Object.entries(map)
      .filter(([, paths]) => Array.isArray(paths) && paths.length > 0)
      .map(([alias, paths]) => {
        const host = hostLookup.get(alias);
        return {
          alias,
          label: host?.label ?? alias,
          kind: host?.kind ?? ("ssh" as TargetKind),
          knownHost: Boolean(host),
          paths,
        };
      });
  });

  const totalHiddenProjects = createMemo(() =>
    hiddenProjectGroups().reduce((acc, g) => acc + g.paths.length, 0),
  );

  const hostCounts = createMemo(() => {
    const all = props.hosts.length;
    const local = props.hosts.filter((h) => h.kind === "local").length;
    const wsl = props.hosts.filter((h) => h.kind === "wsl").length;
    const ssh = props.hosts.filter((h) => h.kind === "ssh").length;
    return { all, local, wsl, ssh };
  });

  const filteredHosts = createMemo(() => {
    const f = filter();
    if (f === "all") return props.hosts;
    return props.hosts.filter((h) => h.kind === f);
  });

  const defaultTargetOptions = createMemo(() =>
    props.hosts.map((host) => ({
      value: host.alias,
      label: host.label,
      badge: hostKindLabel(host.kind),
    })),
  );

  const globalModeSummaryLabel = () => {
    switch (props.settings.dataDirMode) {
      case "sharedInsiders":
        return zh.hostDataDirModeOptionsInsiders;
      case "isolated":
        return zh.hostDataDirModeOptions2;
      case "shared":
      default:
        return zh.hostDataDirModeOptions;
    }
  };

  const hostDataDirModeOptions = createMemo(() => [
    {
      value: "default",
      label: zh.hostDataDirModeOptionsLabel3(globalModeSummaryLabel()),
    },
    {
      value: "shared",
      label: zh.hostDataDirModeOptionsLabel,
    },
    {
      value: "sharedInsiders",
      label: zh.hostDataDirModeOptionsInsidersLabel,
    },
    {
      value: "isolated",
      label: zh.hostDataDirModeOptionsLabel2,
    },
  ]);

  const hostLsProxyModeOptions = [
    { value: "system", label: zh.clientProxyModeSystem },
    { value: "direct", label: zh.clientProxyModeDirect },
    { value: "custom", label: zh.clientProxyModeCustom },
  ] as const;

  const selectedLsHost = createMemo(() => props.hosts.find((h) => h.alias === lsHostAlias()));
  const selectedLsStatus = createMemo(() => {
    const alias = lsHostAlias();
    return alias ? lsStatuses[hostKey(alias)] : undefined;
  });

  const selectedLsUnified = createMemo(() =>
    buildUnifiedLsVersions(selectedLsStatus(), officialReleases()),
  );

  const diagHostOptions = createMemo(() =>
    props.hosts.map((host) => {
      const online = props.sessions[hostKey(host.alias)]?.phase === "online";
      return {
        value: host.alias,
        label: host.label,
        badge: online ? t.phase.online : hostKindLabel(host.kind),
      };
    }),
  );

  const selectedDiagHost = createMemo(() =>
    props.hosts.find((h) => h.alias === diagHostAlias()),
  );

  const selectedDiagOnline = createMemo(
    () => props.sessions[hostKey(diagHostAlias())]?.phase === "online",
  );

  createEffect(() => {
    const valid = props.hosts.some((h) => h.alias === diagHostAlias());
    if (!valid && props.hosts.length > 0) {
      setDiagHostAlias(props.activeHost || props.hosts[0].alias);
    }
  });

  createEffect(() => {
    if (activeTab() !== "diagnostics") {
      const preferred = props.activeHost || props.hosts[0]?.alias || "local";
      if (preferred && props.hosts.some((h) => h.alias === preferred)) {
        setDiagHostAlias(preferred);
      }
    }
  });

  createEffect(() => {
    if (activeTab() !== "clients") return;
    for (const host of props.hosts) {
      const key = hostKey(host.alias);
      const phase = props.sessions[key]?.phase;
      const shouldPreload = host.kind === "local" || phase === "online";
      if (!shouldPreload) continue;
      if (lsStatuses[key] || lsInFlight.has(key) || lsPreloadAttempted.has(key)) continue;
      lsPreloadAttempted.add(key);
      void loadLsStatus(host.alias, { silent: true });
    }
  });

  createEffect(() => {
    if (props.initialLsHost) {
      setActiveTab("clients");
      setLsHostAlias(props.initialLsHost);
      void loadLsStatus(props.initialLsHost);
    }
  });

  createEffect(() => {
    const status = selectedLsStatus();
    if (status) {
      setCustomPathDraft(status.customPath ?? "");
    }
  });

  createEffect(() => {
    const alias = lsHostAlias();
    if (alias && !props.hosts.some((h) => h.alias === alias)) {
      setLsHostAlias("");
    }
  });

  createEffect(() => {
    if (activeTab() === "ssh") {
      void loadSshSecurityData();
    }
  });

  onMount(() => {
    if (props.initialLsHost) {
      void loadLsStatus(props.initialLsHost);
    }
  });

  function showNotice(
    kind: "info" | "success" | "error",
    text: string,
    action?: { label: string; onClick: () => void },
  ) {
    setBanner({
      kind,
      text,
      actionLabel: action?.label,
      onAction: action?.onClick,
    });
  }

  async function reconnectHost(alias: string) {
    setReconnectingHost(alias);
    try {
      if (props.onReconnectHost) {
        await props.onReconnectHost(alias);
      } else {
        await props.onDisconnect(alias);
        await props.onConnect(alias);
      }
    } finally {
      if (reconnectingHost() === alias) {
        setReconnectingHost(null);
      }
    }
  }

  async function saveHostProxyConfig(alias: string, config: LsProxyConfig) {
    const key = hostKey(alias);
    setProxyDrafts(key, { saving: true, error: "" });
    try {
      if (props.onSetHostProxy) {
        await props.onSetHostProxy(alias, config);
      } else {
        const nextMap: Record<string, LsProxyConfig> = { ...(props.settings.hostLsProxies ?? {}) };
        if (config.mode === "system" && !config.url?.trim() && !config.noProxy?.trim()) {
          delete nextMap[alias];
        } else {
          nextMap[alias] = config;
        }
        await updateSettings({ hostLsProxies: nextMap });
      }
      setProxyDrafts(key, {
        mode: config.mode,
        url: config.url ?? "",
        noProxy: config.noProxy ?? "",
        saving: false,
        error: "",
      });
    } catch (err) {
      setProxyDrafts(key, {
        saving: false,
        error: zh.clientProxySaveFailed(String(err)),
      });
    }
  }

  async function restartHostLsForProxy(alias: string) {
    if (restartingProxyHost() === alias) return;
    if ((props.activeStreamCount ?? 0) > 0) {
      const confirmed = await askConfirm({
        title: zh.clientProxyRestartStreamConfirmTitle,
        message: zh.clientProxyRestartStreamConfirmMessage,
        confirmLabel: zh.clientProxyRestartStreamConfirmAction,
        tone: "default",
      });
      if (!confirmed) return;
    }
    setRestartingProxyHost(alias);
    try {
      await invoke("restart_ls_smoothly", { host: alias, force: true });
      await props.onLsRestarted?.(alias);
    } catch (err) {
      showNotice("error", zh.clientProxyRestartFailed(String(err)));
    } finally {
      if (restartingProxyHost() === alias) {
        setRestartingProxyHost(null);
      }
    }
  }

  async function scanLocalTargets() {
    setScanning(true);
    setBanner(null);
    try {
      const found = await invoke<Host[]>("scan_local_targets");
      await props.onRefreshHosts();
      const wslCount = found.filter((h) => h.kind === "wsl").length;
      showNotice(
        "success",
        wslCount > 0
          ? zh.scanLocalTargets(wslCount)
          : zh.scanLocalTargets2,
      );
    } catch (err) {
      showNotice("error", zh.scanLocalTargets3(String(err)));
    } finally {
      setScanning(false);
    }
  }

  async function fetchOfficialReleases() {
    setFetchingReleases(true);
    setBanner(null);
    try {
      const releases = await invoke<LsReleaseItem[]>("ls_fetch_official_releases");
      setOfficialReleases(releases);
      const expCount = releases.filter((r) => !r.verified).length;
      const msg =
        expCount > 0
          ? zh.fetchOfficialReleases(releases.length, expCount)
          : zh.fetchOfficialReleases2(releases.length);
      if (lsHostAlias()) {
        setMoreReleasesOpen(true);
        showNotice("success", msg);
      } else {
        const defaultAlias =
          props.hosts.find((h) => h.alias === props.settings.defaultTarget)?.alias ??
          props.hosts.find((h) => h.kind === "local")?.alias ??
          props.hosts[0]?.alias;
        showNotice(
          "success",
          msg,
          defaultAlias
            ? {
                label: zh.viewVersionList,
                onClick: () =>
                  void openLsManager(defaultAlias, { expandMoreReleases: true }),
              }
            : undefined,
        );
      }
    } catch (err) {
      showNotice("error", zh.fetchOfficialReleases3(String(err)));
    } finally {
      setFetchingReleases(false);
    }
  }

  async function testSshHost(host: Host) {
    const key = hostKey(host.alias);
    setTestStates(key, { busy: true, ok: undefined, message: zh.testSshHostMessage });
    try {
      const output = await props.runWithHostKeyRetry(() =>
        invoke<string>("test_ssh_host", { alias: host.alias }),
      );
      setTestStates(key, {
        busy: false,
        ok: true,
        message: output ? zh.testSshHost(output.trim()) : zh.testSshHost2,
      });
    } catch (err) {
      setTestStates(key, {
        busy: false,
        ok: false,
        message: zh.testSshHostMessage2(String(err)),
      });
    }
  }

  async function deleteSshHost(host: Host) {
    const ok = await askConfirm({
      title: zh.okTitle,
      message: zh.okMessage(host.label),
      confirmLabel: zh.okConfirmLabel,
      tone: "danger",
    });
    if (!ok) return;
    setDeletingAlias(host.alias);
    try {
      await invoke("delete_ssh_host", { alias: host.alias });
      if (lsHostAlias() === host.alias) setLsHostAlias("");
      await props.onDeletedHost(host.alias);
      showNotice("success", zh.deleteSshHost(host.label));
    } catch (err) {
      showNotice("error", zh.deleteSshHost2(String(err)));
    } finally {
      setDeletingAlias(null);
    }
  }

  async function openLsManager(alias: string, options?: { expandMoreReleases?: boolean }) {
    setLsHostAlias(alias);
    setLsNotice(hostKey(alias), undefined);
    setCustomPathOpen(false);
    setMoreReleasesOpen(Boolean(options?.expandMoreReleases));
    setShowAllOtherReleases(false);
    setOfficialImportOpen(false);
    setOfficialImportTouched(false);
    requestAnimationFrame(() => {
      if (lsPanelRef && !lsPanelRef.contains(document.activeElement) && isTopmostModal(lsPanelRef)) {
        restoreOverlayFocus(lsPanelRef);
      }
    });
    await loadLsStatus(alias);
  }

  async function loadLsStatus(alias: string, options?: { silent?: boolean }) {
    const key = hostKey(alias);
    if (lsInFlight.has(key)) return;
    lsInFlight.add(key);
    const silent = Boolean(options?.silent);
    setLsLoading(key, true);
    if (!silent) {
      setLsError(key, undefined);
    }
    try {
      const status = silent
        ? await invoke<LsStatus>("ls_status", { host: alias })
        : await props.runWithHostKeyRetry(() =>
            invoke<LsStatus>("ls_status", { host: alias }),
          );
      setLsStatuses(key, status);
      if (lsHostAlias() === alias) {
        setCustomPathDraft(status.customPath ?? "");
      }
    } catch (err) {
      if (!silent) {
        setLsError(key, String(err));
      }
    } finally {
      lsInFlight.delete(key);
      setLsLoading(key, false);
    }
  }

  function formatDisplayVersionForStatus(version: string, status?: LsStatus): string {
    if (status) {
      const item = status.installed.find((i) => i.version === version);
      if (item) {
        const matched = resolveImportedMatchedVersion(item, status.officialCandidates);
        if (matched) return formatLsVersion(matched);
      }
    }
    return formatLsVersion(version);
  }

  async function installLsRelease(alias: string, release: LsReleaseItem, autoActivate = true) {
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsNotice(key, undefined);
    setLsActionBusy(key, `install:${release.version}`);
    setInstallProgress(key, {
      stage: "probing",
      version: release.version,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      message: zh.installLsReleaseMessage,
    });
    try {
      const updated = await props.runWithHostKeyRetry(async () => {
        const channel = new Channel<LsInstallProgress>();
        channel.onmessage = (progress) => {
          setInstallProgress(key, progress);
        };
        return invoke<LsStatus>("ls_install", {
          host: alias,
          version: release.version,
          executionId: release.executionId || null,
          onProgress: channel,
        });
      });
      setLsStatuses(key, updated);

      const isOnline = props.sessions[key]?.phase === "online";
      const runningVer = props.sessions[key]?.languageServerVersion;
      const shouldActivate =
        autoActivate &&
        (updated.activeVersion !== release.version ||
          Boolean(updated.customPath) ||
          (isOnline && runningVer !== release.version));

      if (shouldActivate) {
        setLsActionBusy(key, `activate:${release.version}`);
        setInstallProgress(key, {
          stage: "activating",
          version: release.version,
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          message: zh.stageLabel5,
        });
        try {
          const activated = await props.runWithHostKeyRetry(() =>
            invoke<LsStatus>("ls_activate", { host: alias, version: release.version }),
          );
          setLsStatuses(key, activated);
          props.onLsVersionActivated?.(alias, release.version);
          const displayVer = formatDisplayVersionForStatus(release.version, activated);
          const msg = isOnline
            ? zh.activateLsVersion(displayVer)
            : zh.installAndActivateOffline(displayVer);
          setLsNotice(key, { kind: "success", text: msg });
          showNotice("success", msg);
        } catch (actErr) {
          if (isActivationDeferredByActiveTask(actErr)) {
            setLsNotice(key, { kind: "info", text: zh.lsReadyDeferredSwitch });
            showNotice("info", zh.lsReadyDeferredSwitch);
          } else {
            setLsError(key, zh.activateLsVersion3(String(actErr)));
          }
        }
      } else {
        if (updated.activeVersion === release.version && !updated.customPath) {
          props.onLsVersionActivated?.(alias, release.version);
        }
        const msg = zh.installLsRelease(selectedLsHost()?.label ?? alias, release.version);
        setLsNotice(key, { kind: "success", text: msg });
        showNotice("success", msg);
      }
    } catch (err) {
      setLsError(key, zh.installLsRelease2(String(err)));
    } finally {
      setLsActionBusy(key, undefined);
      setTimeout(() => {
        if (!lsActionBusy[key]) {
          setInstallProgress(key, undefined);
        }
      }, 1500);
    }
  }

  async function importOfficialLs(
    alias: string,
    candidatePath: string,
    version?: string | null,
    autoActivate = true,
    candidateSizeBytes?: number,
  ) {
    const key = hostKey(alias);
    const prevVersions = new Set((lsStatuses[key]?.installed ?? []).map((i) => i.version));
    setLsError(key, undefined);
    setLsNotice(key, undefined);
    setLsActionBusy(key, `import:${candidatePath}`);
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_import_official", {
          host: alias,
          candidatePath,
          version: version ?? null,
        }),
      );
      setLsStatuses(key, updated);

      const targetVersion =
        (version && updated.installed.find((i) => i.version === version)?.version) ??
        updated.installed.find((i) => i.source === "imported" && !prevVersions.has(i.version))?.version ??
        (candidateSizeBytes != null
          ? updated.installed.find((i) => i.source === "imported" && i.sizeBytes === candidateSizeBytes)?.version
          : undefined) ??
        updated.installed.find((i) => i.source === "imported")?.version ??
        updated.activeVersion ??
        null;

      const isOnline = props.sessions[key]?.phase === "online";
      const runningVer = props.sessions[key]?.languageServerVersion;
      const shouldActivate =
        autoActivate &&
        Boolean(targetVersion) &&
        (updated.activeVersion !== targetVersion ||
          Boolean(updated.customPath) ||
          (isOnline && runningVer !== targetVersion));

      if (shouldActivate && targetVersion) {
        setLsActionBusy(key, `activate:${targetVersion}`);
        try {
          const activated = await props.runWithHostKeyRetry(() =>
            invoke<LsStatus>("ls_activate", { host: alias, version: targetVersion }),
          );
          setLsStatuses(key, activated);
          props.onLsVersionActivated?.(alias, targetVersion);
          const displayVer = formatDisplayVersionForStatus(targetVersion, activated);
          const msg = isOnline
            ? zh.activateLsVersion(displayVer)
            : zh.importAndActivateOffline(displayVer);
          setLsNotice(key, { kind: "success", text: msg });
          showNotice("success", msg);
        } catch (actErr) {
          if (isActivationDeferredByActiveTask(actErr)) {
            setLsNotice(key, { kind: "info", text: zh.lsReadyDeferredSwitch });
            showNotice("info", zh.lsReadyDeferredSwitch);
          } else {
            setLsError(key, zh.activateLsVersion3(String(actErr)));
          }
        }
      } else {
        if (targetVersion && updated.activeVersion === targetVersion && !updated.customPath) {
          props.onLsVersionActivated?.(alias, targetVersion);
        }
        setLsNotice(key, { kind: "success", text: zh.importOfficialLs });
        showNotice("success", zh.importOfficialLs);
      }
    } catch (err) {
      setLsError(key, zh.importOfficialLs2(String(err)));
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function activateLsVersion(alias: string, version: string) {
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsNotice(key, undefined);
    setLsActionBusy(key, `activate:${version}`);
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_activate", { host: alias, version }),
      );
      setLsStatuses(key, updated);
      props.onLsVersionActivated?.(alias, version);
      const isOnline = props.sessions[key]?.phase === "online";
      const displayVer = formatDisplayVersionForStatus(version, updated);
      const msg = isOnline
        ? zh.activateLsVersion(displayVer)
        : zh.activateLsVersion2(displayVer);
      setLsNotice(key, { kind: "success", text: msg });
      showNotice("success", msg);
    } catch (err) {
      if (isActivationDeferredByActiveTask(err)) {
        setLsNotice(key, { kind: "info", text: zh.lsSwitchDeferredByActiveTask });
        showNotice("info", zh.lsSwitchDeferredByActiveTask);
      } else {
        setLsError(key, zh.activateLsVersion3(String(err)));
      }
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function uninstallLsVersion(alias: string, version: string) {
    const key = hostKey(alias);
    const displayVer = formatDisplayVersionForStatus(version, lsStatuses[key]);
    const ok = await askConfirm({
      title: zh.okTitle2,
      message: zh.okMessage2(displayVer),
      confirmLabel: commonText.confirmDelete,
      tone: "danger",
    });
    if (!ok) return;
    setLsError(key, undefined);
    setLsActionBusy(key, `uninstall:${version}`);
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_uninstall", { host: alias, version }),
      );
      setLsStatuses(key, updated);
      const msg = zh.uninstallLsVersion(displayVer);
      setLsNotice(key, { kind: "success", text: msg });
      showNotice("success", msg);
    } catch (err) {
      setLsError(key, zh.uninstallLsVersion2(String(err)));
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function handleBrowseCustomLsPath(targetAlias: string) {
    const key = hostKey(targetAlias);
    if (!nativeDialogAvailable || browsingLsPath() || lsActionBusy[key] === "customPath") return;
    const token = ++lsBrowseToken;
    setBrowsingLsPath(true);
    let didPick = false;
    try {
      const picked = await pickLocalFile({
        title: zh.browseCustomLsTitle,
        defaultPath: customPathDraft().trim() || undefined,
      });
      if (token !== lsBrowseToken || lsHostAlias() !== targetAlias) return;
      if (picked) {
        didPick = true;
        setCustomPathDraft(picked);
      }
    } finally {
      if (token === lsBrowseToken) {
        setBrowsingLsPath(false);
        queueMicrotask(() => {
          if (token !== lsBrowseToken || lsHostAlias() !== targetAlias) return;
          const target = didPick
            ? (customLsInputRef?.isConnected ? customLsInputRef : lsPanelRef)
            : (customLsBrowseBtnRef?.isConnected && !customLsBrowseBtnRef.disabled
                ? customLsBrowseBtnRef
                : customLsInputRef?.isConnected
                  ? customLsInputRef
                  : lsPanelRef);
          target?.focus();
        });
      }
    }
  }

  async function saveCustomLsPath(alias: string, pathValue: string | null) {
    if (browsingLsPath()) return;
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsActionBusy(key, "customPath");
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_set_custom_path", { host: alias, path: pathValue }),
      );
      setLsStatuses(key, updated);
      setCustomPathDraft(updated.customPath ?? "");
      const msg = pathValue ? zh.saveCustomLsPath : zh.saveCustomLsPath2;
      setLsNotice(key, { kind: "success", text: msg });
      showNotice("success", msg);
    } catch (err) {
      setLsError(key, zh.saveCustomLsPath3(String(err)));
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function loadSshSecurityData() {
    setSshTabError("");
    setKeyLoading(true);
    setKnownLoading(true);
    try {
      const [key, records] = await Promise.all([
        invoke<string>("app_ssh_public_key"),
        invoke<KnownHostRecord[]>("list_known_hosts"),
      ]);
      setPublicKey(key.trim());
      setKnownHosts(records);
    } catch (err) {
      setSshTabError(zh.loadSshSecurityData(String(err)));
    } finally {
      setKeyLoading(false);
      setKnownLoading(false);
    }
  }

  async function copyAppPublicKey() {
    const key = publicKey();
    if (!key) return;
    if (await copyText(key)) {
      setKeyCopied(true);
      setTimeout(() => setKeyCopied(false), 1800);
    } else {
      setSshTabError(commonText.clipboardWriteFailed);
    }
  }

  async function regenerateAppKey() {
    const ok = await askConfirm({
      title: zh.okTitle3,
      message:
        zh.okMessage3,
      confirmLabel: zh.okConfirmLabel3,
      tone: "danger",
    });
    if (!ok) return;
    setRegenerating(true);
    setSshTabError("");
    try {
      const nextKey = await invoke<string>("regenerate_app_ssh_key");
      setPublicKey(nextKey.trim());
      setKeyCopied(false);
    } catch (err) {
      setSshTabError(zh.regenerateAppKey(String(err)));
    } finally {
      setRegenerating(false);
    }
  }

  async function removeKnownHost(endpoint: string) {
    const ok = await askConfirm({
      title: zh.okTitle4,
      message: zh.okMessage4(endpoint),
      confirmLabel: zh.okConfirmLabel4,
      tone: "danger",
    });
    if (!ok) return;
    setRemovingEndpoint(endpoint);
    setSshTabError("");
    try {
      await invoke("remove_known_host", { endpoint });
      setKnownHosts((prev) => prev.filter((item) => item.endpoint !== endpoint));
    } catch (err) {
      setSshTabError(zh.removeKnownHost(String(err)));
    } finally {
      setRemovingEndpoint(null);
    }
  }

  async function updateSettings(patch: Partial<ExtendedAppSettings>): Promise<void> {
    const next: ExtendedAppSettings = { ...props.settings, ...patch };
    setSavingSettings(true);
    setSettingsError("");
    setSettingsSavedHint("");
    try {
      const saved = await invoke<ExtendedAppSettings>("save_app_settings", { settings: next });
      props.onSettingsSaved(saved);
      setSettingsSavedHint(zh.updateSettings);
      setTimeout(() => setSettingsSavedHint(""), 1800);
    } catch (err) {
      setSettingsError(zh.updateSettings2(String(err)));
    } finally {
      setSavingSettings(false);
    }
  }

  function handleResponseLanguageSelect(value: string): void {
    if (value === CUSTOM_RESPONSE_LANGUAGE_VALUE) {
      const sel = responseLanguageSelection();
      setCustomResponseLangDraft(sel.isCustom ? sel.normalized : "");
      setCustomResponseLangOpen(true);
      queueMicrotask(() => customResponseLangInputRef?.focus());
      return;
    }
    setCustomResponseLangOpen(false);
    setCustomResponseLangDraft("");
    if (sanitizeResponseLanguage(props.settings.responseLanguage) !== value) {
      void updateSettings({ responseLanguage: value });
    }
  }

  function commitCustomResponseLanguage(): void {
    const cleaned = sanitizeResponseLanguage(customResponseLangDraft());
    setCustomResponseLangDraft(cleaned);
    if (!cleaned || isPresetResponseLanguage(cleaned)) {
      setCustomResponseLangOpen(false);
    }
    if (cleaned !== sanitizeResponseLanguage(props.settings.responseLanguage)) {
      void updateSettings({ responseLanguage: cleaned });
    }
  }

  async function restoreHiddenProject(hostAlias: string, projectPath: string) {
    const current = props.settings.hiddenProjects ?? {};
    const nextMap: Record<string, string[]> = {};
    for (const [k, list] of Object.entries(current)) {
      if (k === hostAlias) {
        const filtered = list.filter((p) => p !== projectPath);
        if (filtered.length > 0) nextMap[k] = filtered;
      } else if (list.length > 0) {
        nextMap[k] = list;
      }
    }
    await updateSettings({ hiddenProjects: nextMap });
    await props.onUnhideProject?.(hostAlias, projectPath);
  }

  async function restoreAllHiddenProjectsForHost(hostAlias: string) {
    const current = props.settings.hiddenProjects ?? {};
    const toRestore = current[hostAlias] ?? [];
    const nextMap: Record<string, string[]> = {};
    for (const [k, list] of Object.entries(current)) {
      if (k !== hostAlias && list.length > 0) {
        nextMap[k] = list;
      }
    }
    await updateSettings({ hiddenProjects: nextMap });
    for (const p of toRestore) {
      await props.onUnhideProject?.(hostAlias, p);
    }
  }

  function commitCompactDraft() {
    const parsed = Number.parseInt(compactDraftK().trim(), 10);
    const clampedK = Number.isFinite(parsed) && parsed > 0 ? Math.min(2000, parsed) : 0;
    const nextTokens = clampedK * 1000;
    setCompactDraftK(String(clampedK));
    if (nextTokens !== (props.settings.autoCompactTokens ?? 0)) {
      void updateSettings({ autoCompactTokens: nextTokens });
    }
  }

  function commitStallDraft() {
    const parsed = Number.parseInt(stallDraftMin().trim(), 10);
    const clamped = Number.isFinite(parsed) && parsed > 0 ? Math.min(60, parsed) : 0;
    setStallDraftMin(String(clamped));
    if (clamped !== (props.settings.stallHintMinutes ?? 5)) {
      void updateSettings({ stallHintMinutes: clamped });
    }
  }

  function lsSummaryBadge(host: Host): { text: string; tone: "ok" | "warn" | "muted" } {
    const cached = lsStatuses[hostKey(host.alias)];
    if (cached) {
      if (cached.customPath) return { text: zh.lsSummaryBadgeText, tone: "ok" };
      const unified = buildUnifiedLsVersions(cached, officialReleases());
      if (unified.activeVersion) return { text: `LS ${formatLsVersion(unified.activeVersion)}`, tone: "ok" };
      if (!cached.supported) return { text: zh.lsSummaryBadgeText2, tone: "warn" };
      if (needsLocalLsSetup(cached)) return { text: zh.lsSummaryBadgeText3, tone: "warn" };
      return { text: zh.lsSummaryBadgeText3, tone: "muted" };
    }
    const liveVer = props.sessions[hostKey(host.alias)]?.languageServerVersion;
    if (liveVer) return { text: `LS ${formatLsVersion(liveVer)}`, tone: "ok" };
    return { text: zh.lsSummaryBadgeText4, tone: "muted" };
  }

  return (
    <div class="settings-shell">
      <header class="settings-topbar" data-tauri-drag-region={macDragRegion()}>
        <div class="settings-topbar-left">
          <button type="button" class="secondary compact settings-back-btn" onClick={props.onBack}>
            <ArrowLeft size={14} />
            {zh.secondary}
          </button>
          <div class="settings-title-group">
            <h1>{zh.h1}</h1>
            <span>{zh.span}</span>
          </div>
        </div>
        <div class="settings-search-wrap" data-tauri-drag-region="false">
          <Search size={14} class="settings-search-icon" />
          <input
            type="search"
            class="settings-search-input"
            placeholder={zh.placeholder}
            aria-label={zh.ariaLabel}
            value={settingsSearch()}
            onInput={(e) => setSettingsSearch(e.currentTarget.value)}
          />
          <Show when={settingsSearch().trim().length > 0}>
            <button
              type="button"
              class="settings-search-clear"
              aria-label={commonText.clearSearch}
              onClick={() => setSettingsSearch("")}
            >
              <X size={12} />
            </button>
          </Show>
        </div>
      </header>

      <Show when={settingsSearch().trim().length > 0}>
        <div class="settings-search-bar-results">
          <Show
            when={searchMatches().length > 0}
            fallback={<span class="settings-search-empty">{zh.settingsSearchEmpty}{settingsSearch()}{zh.settingsSearchEmpty2}</span>}
          >
            <span class="settings-search-label">{zh.settingsSearchLabel}</span>
            <For each={searchMatches()}>
              {(hit) => (
                <button
                  type="button"
                  class="settings-search-chip"
                  classList={{ active: activeTab() === hit.tab }}
                  onClick={() => setActiveTab(hit.tab)}
                >
                  {hit.title}
                </button>
              )}
            </For>
          </Show>
        </div>
      </Show>

      <div class="settings-layout">
        <nav class="settings-nav" aria-label={zh.ariaLabel3}>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "clients" }}
            aria-current={activeTab() === "clients" ? "page" : undefined}
            onClick={() => setActiveTab("clients")}
          >
            <Cpu size={ICON_SIZE.sm} />
            <span>{zh.span2}</span>
            <span class="settings-nav-count">{props.hosts.length}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "ssh" }}
            aria-current={activeTab() === "ssh" ? "page" : undefined}
            onClick={() => setActiveTab("ssh")}
          >
            <KeyRound size={ICON_SIZE.sm} />
            <span>{zh.span3}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "workflow" }}
            aria-current={activeTab() === "workflow" ? "page" : undefined}
            onClick={() => setActiveTab("workflow")}
          >
            <Sliders size={ICON_SIZE.sm} />
            <span>{zh.span4}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "notifications" }}
            aria-current={activeTab() === "notifications" ? "page" : undefined}
            onClick={() => setActiveTab("notifications")}
          >
            <Bell size={ICON_SIZE.sm} />
            <span>{zh.spanNotifications}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "appearance" }}
            aria-current={activeTab() === "appearance" ? "page" : undefined}
            onClick={() => setActiveTab("appearance")}
          >
            <Palette size={ICON_SIZE.sm} />
            <span>{zh.spanAppearance}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "extensions" }}
            aria-current={activeTab() === "extensions" ? "page" : undefined}
            onClick={() => setActiveTab("extensions")}
          >
            <Plug size={ICON_SIZE.sm} />
            <span>{zh.span5}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "plugins" }}
            aria-current={activeTab() === "plugins" ? "page" : undefined}
            onClick={() => setActiveTab("plugins")}
          >
            <Box size={ICON_SIZE.sm} />
            <span>{zh.spanPlugins}</span>
            <Show when={pluginHost.plugins().length > 0}>
              <span class="settings-nav-count">{pluginHost.plugins().length}</span>
            </Show>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "mobile_link" }}
            aria-current={activeTab() === "mobile_link" ? "page" : undefined}
            onClick={() => setActiveTab("mobile_link")}
          >
            <Smartphone size={ICON_SIZE.sm} />
            <span>{zh.spanMobileLink}</span>
            <Show when={mobileConnectedCount() > 0}>
              <span class="settings-nav-count">{mobileConnectedCount()}</span>
            </Show>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "remote_workspace" }}
            aria-current={activeTab() === "remote_workspace" ? "page" : undefined}
            onClick={() => setActiveTab("remote_workspace")}
          >
            <Monitor size={ICON_SIZE.sm} />
            <span>{zh.spanRemoteWorkspace}</span>
            <Show when={remoteSession()?.connected}>
              <span class="settings-nav-count">连</span>
            </Show>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "browser" }}
            aria-current={activeTab() === "browser" ? "page" : undefined}
            onClick={() => setActiveTab("browser")}
          >
            <Globe size={ICON_SIZE.sm} />
            <span>{zh.spanBrowser}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "diagnostics" }}
            aria-current={activeTab() === "diagnostics" ? "page" : undefined}
            onClick={() => setActiveTab("diagnostics")}
          >
            <Stethoscope size={ICON_SIZE.sm} />
            <span>{zh.spanDiagnostics}</span>
            <Show when={(props.diagnosticsErrorCount ?? 0) > 0}>
              <span class="settings-nav-count is-danger">
                {props.diagnosticsErrorCount}
              </span>
            </Show>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "desktop_update" }}
            aria-current={activeTab() === "desktop_update" ? "page" : undefined}
            onClick={() => setActiveTab("desktop_update")}
          >
            <AppWindow size={ICON_SIZE.sm} />
            <span>{zh.spanDesktopUpdate}</span>
          </button>
          <button
            type="button"
            class="settings-nav-item"
            classList={{ active: activeTab() === "shortcuts_data" }}
            aria-current={activeTab() === "shortcuts_data" ? "page" : undefined}
            onClick={() => setActiveTab("shortcuts_data")}
          >
            <Keyboard size={ICON_SIZE.sm} />
            <span>{zh.span6}</span>
          </button>
        </nav>

        <div class="settings-content">
          {/* TAB 1: 客户端管理 */}
          <Show when={activeTab() === "clients"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>{zh.h2}</h2>
                  <p>{zh.p}</p>
                </div>
                <div class="settings-head-actions">
                  <button
                    type="button"
                    class="secondary"
                    disabled={scanning()}
                    onClick={() => void scanLocalTargets()}
                  >
                    <RefreshCw size={ICON_SIZE.sm} classList={{ spin: scanning() }} />
                    {zh.secondary2}
                  </button>
                  <button
                    type="button"
                    class="secondary"
                    disabled={fetchingReleases()}
                    onClick={() => void fetchOfficialReleases()}
                  >
                    <Download size={ICON_SIZE.sm} classList={{ spin: fetchingReleases() }} />
                    {zh.secondary3}
                  </button>
                  <button type="button" class="primary" onClick={props.onAddSshHost}>
                    <Plus size={ICON_SIZE.sm} />
                    {zh.primary}
                  </button>
                </div>
              </div>

              <Show when={banner()}>
                {(item) => (
                  <div class={`settings-banner ${item().kind}`} role="status">
                    <span>{item().text}</span>
                    <div class="settings-banner-actions">
                      <Show when={item().actionLabel && item().onAction}>
                        <button
                          type="button"
                          class="secondary compact settings-banner-cta"
                          onClick={() => item().onAction?.()}
                        >
                          {item().actionLabel}
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="icon"
                        aria-label={commonText.dismissNotice}
                        onClick={() => setBanner(null)}
                      >
                        <X size={ICON_SIZE.sm} />
                      </button>
                    </div>
                  </div>
                )}
              </Show>

              <div class="filter-bar" role="tablist" aria-label={zh.ariaLabel5}>
                {(
                  [
                    { id: "all", label: commonText.all, count: hostCounts().all },
                    { id: "local", label: commonText.localHost, count: hostCounts().local },
                    { id: "wsl", label: "WSL", count: hostCounts().wsl },
                    { id: "ssh", label: "SSH", count: hostCounts().ssh },
                  ] as const
                ).map((item) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filter() === item.id}
                    class="filter-pill"
                    classList={{ active: filter() === item.id }}
                    onClick={() => setFilter(item.id)}
                  >
                    <span>{item.label}</span>
                    <span class="filter-count">{item.count}</span>
                  </button>
                ))}
              </div>

              <Show
                when={filteredHosts().length > 0}
                fallback={
                  <div class="settings-empty-card">
                    <Server size={ICON_SIZE.lg} />
                    <p>{zh.p2}</p>
                    <Show when={filter() === "ssh"}>
                      <button type="button" class="primary" onClick={props.onAddSshHost}>
                        <Plus size={ICON_SIZE.sm} />
                        {zh.primary}
                      </button>
                    </Show>
                  </div>
                }
              >
                <div class="client-card-grid">
                  <For each={filteredHosts()}>
                    {(host) => {
                      const key = hostKey(host.alias);
                      const sess = () => props.sessions[key] ?? { phase: "offline" as const };
                      const phase = () => sess().phase;
                      const isConnected = () => phase() !== "offline";
                      const isBusyConnecting = () => phase() === "connecting" || phase() === "starting";
                      const isDefault = () => props.settings.defaultTarget === host.alias;
                      const isLsSelected = () => lsHostAlias() === host.alias;
                      const testState = () => testStates[key];
                      const badge = () => lsSummaryBadge(host);
                      const overrideMode = () => props.settings.hostDataDirModes?.[host.alias];
                      const activeMode = () => effectiveDataDirMode(props.settings, host.alias);
                      const isStoppingConflict = () => props.stoppingConflictHost === host.alias;

                      return (
                        <article class="client-card" classList={{ "ls-selected": isLsSelected() }}>
                          <div class="client-card-top">
                            <div class={`client-kind-icon kind-${host.kind}`}>
                              <HostKindIcon kind={host.kind} size={ICON_SIZE.md} />
                            </div>
                            <div class="client-main-info">
                              <div class="client-title-row">
                                <strong>{host.label}</strong>
                                <span class={`kind-pill kind-${host.kind}`}>{hostKindLabel(host.kind)}</span>
                                <Show when={isDefault()}>
                                  <span class="default-pill">{zh.defaultPill}</span>
                                </Show>
                              </div>
                              <div class="client-meta-row">
                                <span class="client-endpoint">{hostEndpointSummary(host)}</span>
                                <Show when={host.kind === "ssh"}>
                                  <span class="auth-pill">{authMethodLabel(host.authMethod)}</span>
                                </Show>
                                <button
                                  type="button"
                                  class={`ls-summary-pill is-clickable tone-${badge().tone}`}
                                  title={zh.lsSummaryBadgeClickTitle}
                                  onClick={() => void openLsManager(host.alias)}
                                >
                                  <HardDrive size={ICON_SIZE.xs} />
                                  {badge().text}
                                </button>
                              </div>
                            </div>
                            <div class="client-phase-badge">
                              <span class={"status-dot " + phase()} />
                              <span>{t.phase[phase()]}</span>
                            </div>
                          </div>

                          <Show when={sess().conflict}>
                            {(conflict) => (
                              <OfficialConflictGuide
                                conflict={conflict()}
                                variant="compact"
                                stopping={isStoppingConflict()}
                                onRetryShared={() => props.onConnect(host.alias)}
                                onStopOfficialAndConnect={() => props.onStopConflict(host.alias, conflict())}
                                onSwitchIsolatedPermanent={() => props.onSetHostMode(host.alias, "isolated", true)}
                                onConnectIsolatedOnce={() => props.onConnect(host.alias, { isolated: true })}
                              />
                            )}
                          </Show>

                          <Show when={sess().runtimeConflict}>
                            {(conflict) => (
                              <div class="client-inline-note warn">
                                <span>{conflict().reason}</span>
                                <div class="client-conflict-actions">
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    onClick={() => void props.onDisconnect(host.alias)}
                                  >
                                    {zh.secondary8}
                                  </button>
                                </div>
                              </div>
                            )}
                          </Show>

                          <Show when={sess().error}>
                            <div class="client-inline-note error">{sess().error}</div>
                          </Show>

                          <Show when={testState()?.message}>
                            <div
                              class="client-inline-note"
                              classList={{
                                success: testState()?.ok === true,
                                error: testState()?.ok === false,
                              }}
                            >
                              {testState()?.message}
                            </div>
                          </Show>

                          {(() => {
                            const cached = () => lsStatuses[key];
                            const loadingLs = () => !!lsLoading[key];
                            const unified = createMemo(() =>
                              buildUnifiedLsVersions(cached(), officialReleases()),
                            );
                            const needsSetup = () => needsLocalLsSetup(cached());
                            const hasOfficialCand = () => (cached()?.officialCandidates.length ?? 0) > 0;
                            const liveVer = () => sess().languageServerVersion;
                            return (
                              <div class="client-ls-row" classList={{ "is-warn": needsSetup() }}>
                                <span class="client-ls-label">{zh.clientLsRowLabel}</span>
                                <div class="client-ls-value">
                                  <Show
                                    when={cached()}
                                    fallback={
                                      <Show
                                        when={liveVer()}
                                        fallback={
                                          <span class="client-ls-muted">
                                            {loadingLs() ? zh.clientLsLoading : zh.clientLsUnprobed}
                                          </span>
                                        }
                                      >
                                        {(ver) => (
                                          <div class="client-ls-meta">
                                            <strong class="client-ls-version">{formatLsVersion(ver())}</strong>
                                          </div>
                                        )}
                                      </Show>
                                    }
                                  >
                                    {(st) => {
                                      const activeSrc = () =>
                                        st().customPath ? ("custom" as const) : unified().activeSource;
                                      return (
                                        <Show
                                          when={!needsSetup()}
                                          fallback={
                                            <span class="client-ls-warn-text">
                                              {hasOfficialCand()
                                                ? zh.clientLsNeedSetupOfficial
                                                : !st().supported
                                                  ? zh.clientLsUnsupported
                                                  : zh.clientLsNeedSetupMissing}
                                            </span>
                                          }
                                        >
                                          <div class="client-ls-meta">
                                            <strong class="client-ls-version">
                                              {st().customPath
                                                ? zh.formatLsVersion
                                                : unified().activeVersion
                                                  ? formatLsVersion(unified().activeVersion!)
                                                  : liveVer()
                                                    ? formatLsVersion(liveVer()!)
                                                    : zh.strong}
                                            </strong>
                                            <Show when={activeSrc()}>
                                              {(src) => (
                                                <span class={`source-pill source-${src()}`}>
                                                  {lsSourceLabel(src())}
                                                </span>
                                              )}
                                            </Show>
                                            <Show
                                              when={
                                                unified().canUpgradeToRecommended &&
                                                unified().recommendedRelease
                                              }
                                            >
                                              {(rec) => (
                                                <span class="client-ls-upgrade-pill">
                                                  {zh.clientLsUpgradeBadge(rec().version)}
                                                </span>
                                              )}
                                            </Show>
                                          </div>
                                        </Show>
                                      );
                                    }}
                                  </Show>
                                </div>
                                <div class="client-ls-actions">
                                  <button
                                    type="button"
                                    class={needsSetup() ? "primary compact" : "secondary compact"}
                                    classList={{ "active-toggle": !needsSetup() && isLsSelected() }}
                                    onClick={() => void openLsManager(host.alias)}
                                  >
                                    {needsSetup() ? zh.clientLsConfigureNow : zh.clientLsManageBtn}
                                  </button>
                                </div>
                              </div>
                            );
                          })()}

                          {(() => {
                            const configuredAppDataDir = () =>
                              effectiveAppDataDir(props.settings, host.alias);
                            const pendingReconnect = () =>
                              isDataDirModePendingReconnect(
                                phase(),
                                sess().dataDirMode,
                                activeMode(),
                                sess().appDataDir,
                                configuredAppDataDir(),
                              );
                            const isReconnecting = () => reconnectingHost() === host.alias;
                            return (
                              <div class="client-mode-block">
                                <div class="client-mode-row">
                                  <span class="client-mode-label">{zh.clientModeLabel}</span>
                                  <CustomSelect
                                    class="client-mode-select"
                                    compact
                                    ariaLabel={zh.ariaLabel6(host.label)}
                                    value={overrideMode() ?? "default"}
                                    options={hostDataDirModeOptions()}
                                    onChange={(value) =>
                                      void props.onSetHostMode(
                                        host.alias,
                                        value as DataDirMode | "default",
                                        false,
                                      )
                                    }
                                  />
                                  <span
                                    class="client-mode-pill"
                                    classList={{ isolated: activeMode() === "isolated" }}
                                  >
                                    {activeMode() === "sharedInsiders"
                                      ? zh.clientModePillInsiders
                                      : activeMode() === "shared"
                                        ? zh.clientModePill
                                        : zh.clientModePill2}
                                  </span>
                                </div>
                                <p class="client-mode-desc">
                                  {isSharedDataDirMode(activeMode())
                                    ? zh.clientModeDescSharedDir(dataDirNameForMode(activeMode()))
                                    : zh.clientModeDescIsolated}
                                </p>
                                <Show when={pendingReconnect()}>
                                  <div class="client-reconnect-bar" role="status">
                                    <span class="client-reconnect-text">
                                      <AlertTriangle size={ICON_SIZE.xs} />
                                      {zh.clientModePendingReconnect}
                                    </span>
                                    <button
                                      type="button"
                                      class="secondary compact"
                                      disabled={isReconnecting() || isBusyConnecting()}
                                      onClick={() => void reconnectHost(host.alias)}
                                    >
                                      <RefreshCw
                                        size={ICON_SIZE.xs}
                                        classList={{ spin: isReconnecting() }}
                                      />
                                      {isReconnecting()
                                        ? zh.clientModeReconnecting
                                        : zh.clientModeReconnectNow}
                                    </button>
                                  </div>
                                </Show>
                              </div>
                            );
                          })()}

                          {(() => {
                            const savedProxy = () => hostLsProxyConfig(props.settings, host.alias);
                            const draft = () => proxyDrafts[key];
                            const uiMode = (): LsProxyMode => draft()?.mode ?? savedProxy().mode;
                            const draftUrl = () => draft()?.url ?? savedProxy().url ?? "";
                            const draftNoProxy = () => draft()?.noProxy ?? savedProxy().noProxy ?? "";
                            const isSavingProxy = () => Boolean(draft()?.saving);
                            const isAdvancedOpen = () =>
                              draft()?.advancedOpen !== undefined
                                ? Boolean(draft()?.advancedOpen)
                                : draftNoProxy().trim().length > 0;
                            const urlCheck = createMemo(() => validateLsProxyUrl(draftUrl()));
                            const isCustomDirty = () => {
                              const saved = savedProxy();
                              if (saved.mode !== "custom") return true;
                              return (
                                (saved.url ?? "") !== draftUrl().trim() ||
                                (saved.noProxy ?? "") !== normalizeNoProxyList(draftNoProxy())
                              );
                            };
                            const pendingProxyRestart = () =>
                              isLsProxyPendingRestart(phase(), sess().lsProxy, savedProxy());
                            const isRestartingProxy = () => restartingProxyHost() === host.alias;
                            const showWslLoopbackHint = () =>
                              host.kind === "wsl" &&
                              uiMode() === "custom" &&
                              isLoopbackProxyUrl(draftUrl());

                            const handleSelectProxyMode = (nextMode: LsProxyMode) => {
                              const currentUrl = draftUrl().trim();
                              const currentNoProxy = normalizeNoProxyList(draftNoProxy());
                              if (nextMode === "custom") {
                                setProxyDrafts(key, {
                                  mode: "custom",
                                  url: draftUrl(),
                                  noProxy: draftNoProxy(),
                                  error: "",
                                });
                                if (validateLsProxyUrl(currentUrl).valid) {
                                  void saveHostProxyConfig(host.alias, {
                                    mode: "custom",
                                    url: currentUrl,
                                    noProxy: currentNoProxy,
                                  });
                                }
                                return;
                              }
                              setProxyDrafts(key, {
                                mode: nextMode,
                                url: draftUrl(),
                                noProxy: draftNoProxy(),
                                error: "",
                              });
                              void saveHostProxyConfig(host.alias, {
                                mode: nextMode,
                                url: currentUrl,
                                noProxy: currentNoProxy,
                              });
                            };

                            const handleSaveCustomProxy = () => {
                              const check = validateLsProxyUrl(draftUrl());
                              if (!check.valid) {
                                setProxyDrafts(key, {
                                  error:
                                    check.reason === "empty"
                                      ? zh.clientProxyUrlEmpty
                                      : zh.clientProxyUrlInvalid,
                                });
                                return;
                              }
                              const cleanedNoProxy = normalizeNoProxyList(draftNoProxy());
                              void saveHostProxyConfig(host.alias, {
                                mode: "custom",
                                url: check.trimmed,
                                noProxy: cleanedNoProxy,
                              });
                            };

                            return (
                              <div class="client-mode-block">
                                <div class="client-mode-row">
                                  <span class="client-mode-label">{zh.clientProxyLabel}</span>
                                  <CustomSelect
                                    class="client-mode-select"
                                    compact
                                    ariaLabel={zh.clientProxyAria(host.label)}
                                    value={uiMode()}
                                    options={hostLsProxyModeOptions}
                                    disabled={isSavingProxy()}
                                    onChange={(value) => handleSelectProxyMode(value as LsProxyMode)}
                                  />
                                  <span
                                    class="client-mode-pill"
                                    classList={{
                                      "is-muted": uiMode() === "system",
                                      "is-direct": uiMode() === "direct",
                                    }}
                                  >
                                    {uiMode() === "system"
                                      ? zh.clientProxyPillSystem
                                      : uiMode() === "direct"
                                        ? zh.clientProxyPillDirect
                                        : zh.clientProxyPillCustom}
                                  </span>
                                </div>

                                <Show when={uiMode() === "custom"}>
                                  <div class="client-proxy-editor">
                                    <div class="client-proxy-input-row">
                                      <input
                                        type="text"
                                        class="client-proxy-input"
                                        classList={{
                                          "is-invalid":
                                            draftUrl().trim().length > 0 && !urlCheck().valid,
                                        }}
                                        aria-label={zh.clientProxyUrlAria(host.label)}
                                        placeholder={zh.clientProxyUrlPlaceholder}
                                        value={draftUrl()}
                                        disabled={isSavingProxy()}
                                        onInput={(e) =>
                                          setProxyDrafts(key, {
                                            mode: "custom",
                                            url: e.currentTarget.value,
                                            error: "",
                                          })
                                        }
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" && !isCompositionKey(e)) {
                                            e.preventDefault();
                                            handleSaveCustomProxy();
                                          }
                                        }}
                                      />
                                      <button
                                        type="button"
                                        class={isCustomDirty() ? "primary compact" : "secondary compact"}
                                        disabled={isSavingProxy() || !isCustomDirty()}
                                        onClick={handleSaveCustomProxy}
                                      >
                                        {commonText.save}
                                      </button>
                                    </div>

                                    <button
                                      type="button"
                                      class="client-proxy-advanced-toggle"
                                      aria-expanded={isAdvancedOpen()}
                                      onClick={() =>
                                        setProxyDrafts(key, {
                                          advancedOpen: !isAdvancedOpen(),
                                        })
                                      }
                                    >
                                      <Show
                                        when={isAdvancedOpen()}
                                        fallback={<ChevronRight size={ICON_SIZE.xs} />}
                                      >
                                        <ChevronDown size={ICON_SIZE.xs} />
                                      </Show>
                                      <span>{zh.clientProxyNoProxyToggle}</span>
                                    </button>

                                    <Show when={isAdvancedOpen()}>
                                      <input
                                        type="text"
                                        class="client-proxy-input"
                                        aria-label={zh.clientProxyNoProxyAria(host.label)}
                                        placeholder={zh.clientProxyNoProxyPlaceholder}
                                        value={draftNoProxy()}
                                        disabled={isSavingProxy()}
                                        onInput={(e) =>
                                          setProxyDrafts(key, {
                                            mode: "custom",
                                            noProxy: e.currentTarget.value,
                                            error: "",
                                          })
                                        }
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" && !isCompositionKey(e)) {
                                            e.preventDefault();
                                            handleSaveCustomProxy();
                                          }
                                        }}
                                      />
                                    </Show>

                                    <Show when={draft()?.error}>
                                      {(err) => (
                                        <p class="client-proxy-error" role="alert">
                                          {err()}
                                        </p>
                                      )}
                                    </Show>
                                    <Show
                                      when={
                                        !draft()?.error &&
                                        draftUrl().trim().length > 0 &&
                                        !urlCheck().valid
                                      }
                                    >
                                      <p class="client-proxy-error" role="alert">
                                        {zh.clientProxyUrlInvalid}
                                      </p>
                                    </Show>
                                    <Show when={showWslLoopbackHint()}>
                                      <p class="client-proxy-warn">{zh.clientProxyWslLoopbackHint}</p>
                                    </Show>
                                  </div>
                                </Show>

                                <p class="client-mode-desc">
                                  {uiMode() === "system"
                                    ? zh.clientProxyModeSystemDesc
                                    : uiMode() === "direct"
                                      ? zh.clientProxyModeDirectDesc
                                      : zh.clientProxyModeCustomDesc}
                                </p>

                                <Show when={uiMode() !== "custom" && draft()?.error}>
                                  {(err) => (
                                    <p class="client-proxy-error" role="alert">
                                      {err()}
                                    </p>
                                  )}
                                </Show>

                                <Show when={pendingProxyRestart()}>
                                  <div class="client-reconnect-bar" role="status">
                                    <span class="client-reconnect-text">
                                      <AlertTriangle size={ICON_SIZE.xs} />
                                      {zh.clientProxyPendingRestart}
                                    </span>
                                    <button
                                      type="button"
                                      class="secondary compact"
                                      disabled={
                                        isRestartingProxy() ||
                                        reconnectingHost() === host.alias ||
                                        isBusyConnecting()
                                      }
                                      onClick={() => void restartHostLsForProxy(host.alias)}
                                    >
                                      <RefreshCw
                                        size={ICON_SIZE.xs}
                                        classList={{ spin: isRestartingProxy() }}
                                      />
                                      {isRestartingProxy()
                                        ? zh.clientProxyRestarting
                                        : zh.clientProxyRestartNow}
                                    </button>
                                  </div>
                                </Show>
                              </div>
                            );
                          })()}

                          <Show when={phase() === "online"}>
                            {(() => {
                              const q = () => props.quotaForHost?.(host.alias) ?? null;
                              const signedIn = () => Boolean(q()?.accountName || q()?.email);
                              return (
                                <div class="client-account-row">
                                  <span class="client-account-label">账号</span>
                                  <span
                                    class="client-account-value"
                                    classList={{ "is-unsigned": !signedIn() }}
                                    title={q()?.email || q()?.accountName || "未登录"}
                                  >
                                    {signedIn()
                                      ? q()?.email || q()?.accountName
                                      : "当前未登录 Google 账号"}
                                  </span>
                                  <div class="client-account-actions">
                                    <Show
                                      when={signedIn()}
                                      fallback={
                                        <button
                                          type="button"
                                          class="primary compact"
                                          disabled={props.accountBusyHost === host.alias}
                                          onClick={() => props.onAccountLogin?.(host.alias)}
                                        >
                                          <LogIn size={12} />
                                          登录账号
                                        </button>
                                      }
                                    >
                                      <button
                                        type="button"
                                        class="secondary compact"
                                        disabled={props.accountBusyHost === host.alias}
                                        onClick={() => props.onAccountLogin?.(host.alias)}
                                      >
                                        <LogIn size={12} />
                                        切换账号
                                      </button>
                                      <button
                                        type="button"
                                        class="secondary compact client-logout-btn"
                                        disabled={props.accountBusyHost === host.alias}
                                        onClick={() => void props.onAccountLogout?.(host.alias)}
                                      >
                                        <LogOut size={12} />
                                        登出
                                      </button>
                                    </Show>
                                  </div>
                                </div>
                              );
                            })()}
                          </Show>

                          <div class="client-card-actions">
                            <button
                              type="button"
                              class="secondary compact"
                              onClick={() => props.onOpenWorkspace(host.alias)}
                            >
                              <ExternalLink size={12} />
                              {zh.secondary9}
                            </button>

                            <Show
                              when={!isConnected()}
                              fallback={
                                <button
                                  type="button"
                                  class="secondary compact"
                                  disabled={isBusyConnecting()}
                                  onClick={() => void props.onDisconnect(host.alias)}
                                >
                                  <Unplug size={12} />
                                  {zh.secondary10}
                                </button>
                              }
                            >
                              <button
                                type="button"
                                class="primary compact"
                                disabled={isBusyConnecting()}
                                onClick={() => void props.onConnect(host.alias)}
                              >
                                <Plug size={12} />
                                {zh.primary3}
                              </button>
                            </Show>

                            <Show when={host.kind === "ssh"}>
                              <div class="client-ssh-manage">
                                <button
                                  type="button"
                                  class="icon"
                                  title={zh.secondary11}
                                  aria-label={zh.secondary11}
                                  disabled={!!testState()?.busy}
                                  onClick={() => void testSshHost(host)}
                                >
                                  <RefreshCw size={ICON_SIZE.sm} classList={{ spin: !!testState()?.busy }} />
                                </button>
                                <button
                                  type="button"
                                  class="icon"
                                  title={zh.title}
                                  aria-label={zh.title}
                                  onClick={() => props.onEditSshHost(host)}
                                >
                                  <Pencil size={ICON_SIZE.sm} />
                                </button>
                                <button
                                  type="button"
                                  class="icon danger-icon"
                                  title={zh.okTitle}
                                  aria-label={zh.okTitle}
                                  disabled={deletingAlias() === host.alias}
                                  onClick={() => void deleteSshHost(host)}
                                >
                                  <Trash2 size={ICON_SIZE.sm} />
                                </button>
                              </div>
                            </Show>
                          </div>
                        </article>
                      );
                    }}
                  </For>
                </div>
              </Show>

              {/* 默认启动与全局数据目录（归位至客户端管理底部，与上方单机覆写同页联动） */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <HardDrive size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.clientsDefaultsCardTitle}</h3>
                      <p>{zh.clientsDefaultsCardDesc}</p>
                    </div>
                  </div>
                  <Show when={settingsSavedHint()}>
                    <span class="saved-indicator">
                      <Check size={ICON_SIZE.sm} />
                      {settingsSavedHint()}
                    </span>
                  </Show>
                </div>

                <Show when={settingsError()}>
                  <div class="settings-banner error" role="alert">
                    <span>{settingsError()}</span>
                  </div>
                </Show>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong12}</strong>
                    <p>{zh.p27}</p>
                  </div>
                  <label class="switch" aria-label={zh.strong12}>
                    <input
                      type="checkbox"
                      checked={props.settings.autoConnect}
                      disabled={savingSettings()}
                      onChange={(e) => void updateSettings({ autoConnect: e.currentTarget.checked })}
                    />
                    <span class="switch-slider" />
                  </label>
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong13}</strong>
                    <p>{zh.p28}</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel={zh.strong13}
                    value={props.settings.defaultTarget}
                    options={defaultTargetOptions()}
                    placeholder={zh.placeholder2}
                    disabled={savingSettings() || props.hosts.length === 0}
                    onChange={(value) => void updateSettings({ defaultTarget: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-info">
                    <strong>{zh.strong14}</strong>
                    <p>
                      {zh.p29}<code>--app_data_dir</code>{zh.p30}
                    </p>
                  </div>
                  <div class="data-dir-options" role="radiogroup" aria-label={zh.ariaLabel8}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={isSharedDataDirMode(props.settings.dataDirMode)}
                      class="data-dir-option"
                      classList={{ active: isSharedDataDirMode(props.settings.dataDirMode) }}
                      disabled={savingSettings()}
                      onClick={() => {
                        if (!isSharedDataDirMode(props.settings.dataDirMode)) {
                          void updateSettings({ dataDirMode: "shared" });
                        }
                      }}
                    >
                      <div class="data-dir-option-head">
                        <strong>{zh.strong15}</strong>
                        <code>
                          {props.settings.dataDirMode === "sharedInsiders"
                            ? "antigravity-insiders"
                            : "antigravity"}
                        </code>
                      </div>
                      <span>
                        {zh.span13}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={props.settings.dataDirMode === "isolated"}
                      class="data-dir-option"
                      classList={{ active: props.settings.dataDirMode === "isolated" }}
                      disabled={savingSettings()}
                      onClick={() => void updateSettings({ dataDirMode: "isolated" })}
                    >
                      <div class="data-dir-option-head">
                        <strong>{zh.strong16}</strong>
                        <code>antigravity-desktop</code>
                      </div>
                      <span>{zh.span14}</span>
                    </button>
                  </div>
                  <Show when={isSharedDataDirMode(props.settings.dataDirMode)}>
                    <div class="general-setting-row data-dir-insiders-row">
                      <div class="general-setting-info">
                        <strong>{zh.useInsidersDataDirTitle}</strong>
                        <p>{zh.useInsidersDataDirDesc}</p>
                      </div>
                      <label class="switch" aria-label={zh.useInsidersDataDirTitle}>
                        <input
                          type="checkbox"
                          checked={props.settings.dataDirMode === "sharedInsiders"}
                          disabled={savingSettings()}
                          onChange={(e) =>
                            void updateSettings({
                              dataDirMode: e.currentTarget.checked ? "sharedInsiders" : "shared",
                            })
                          }
                        />
                        <span class="switch-slider" />
                      </label>
                    </div>
                  </Show>
                </div>
              </div>

              {/* Inline Detail LS Version Management Panel */}
              <Show when={selectedLsHost()}>
                {(host) => {
                  const alias = () => host().alias;
                  const key = () => hostKey(alias());
                  const status = () => selectedLsStatus();
                  const unified = () => selectedLsUnified();
                  const loading = () => !!lsLoading[key()];
                  const error = () => lsError[key()];
                  const drawerNotice = () => lsNotice[key()];
                  const busy = () => lsActionBusy[key()];
                  const progress = () => installProgress[key()];
                  const isHostOnline = () => props.sessions[key()]?.phase === "online";
                  const visibleMoreRows = createMemo(() => {
                    const all = unified().moreRows;
                    return showAllOtherReleases() ? all : all.slice(0, 5);
                  });
                  const isOfficialImportExpanded = () =>
                    officialImportTouched()
                      ? officialImportOpen()
                      : unified().hasReadyLs && unified().unimportedCandidates.length > 0;

                  const triggerUpgradeToRecommended = () => {
                    const rec = unified().recommendedRelease;
                    if (!rec) return;
                    const existingRow = unified().primaryRows.find(
                      (r) => r.version === rec.version && r.isInstalled && r.activateTarget,
                    );
                    if (existingRow?.activateTarget) {
                      void activateLsVersion(alias(), existingRow.activateTarget);
                    } else {
                      void installLsRelease(alias(), rec, true);
                    }
                  };

                  return (
                    <Portal>
                      <div
                        class="ls-drawer-backdrop"
                        onClick={() => {
                          if (!browsingLsPath()) setLsHostAlias("");
                        }}
                      />
                      <div
                        class="ls-detail-panel"
                        ref={lsPanelRef}
                        role="dialog"
                        aria-modal="true"
                        aria-label={`${host().label}${zh.lsDrawerTitleSuffix}`}
                        tabindex={-1}
                        onKeyDown={(e) => {
                          if (e.defaultPrevented || isCompositionKey(e) || !isTopmostModal(e.currentTarget)) return;
                          if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            if (!browsingLsPath()) setLsHostAlias("");
                          } else {
                            trapOverlayTab(e, e.currentTarget);
                          }
                        }}
                      >
                        <div class="ls-panel-header">
                          <div class="ls-panel-title">
                            <div class={`client-kind-icon small kind-${host().kind}`}>
                              <HostKindIcon kind={host().kind} size={ICON_SIZE.sm} />
                            </div>
                            <div>
                              <div class="ls-panel-title-row">
                                <h3>
                                  {host().label}
                                  {zh.lsDrawerTitleSuffix}
                                </h3>
                                <Show when={status()?.platform}>
                                  {(plat) => (
                                    <span class="ls-platform-pill">{formatPlatformFriendly(plat())}</span>
                                  )}
                                </Show>
                              </div>
                              <span>{zh.lsDrawerSubtitle}</span>
                            </div>
                          </div>
                          <div class="ls-panel-head-actions">
                            <button
                              type="button"
                              class="secondary compact"
                              disabled={loading() || browsingLsPath()}
                              onClick={() => void loadLsStatus(alias())}
                            >
                              <RefreshCw size={ICON_SIZE.xs} classList={{ spin: loading() }} />
                              {zh.secondary12}
                            </button>
                            <button
                              type="button"
                              class="icon"
                              title={commonText.close}
                              aria-label={commonText.close}
                              disabled={browsingLsPath()}
                              onClick={() => {
                                if (!browsingLsPath()) setLsHostAlias("");
                              }}
                            >
                              <X size={ICON_SIZE.md} />
                            </button>
                          </div>
                        </div>

                        <Show when={error()}>
                          <div class="settings-banner error" role="alert">
                            <span>{error()}</span>
                          </div>
                        </Show>

                        <Show when={drawerNotice()}>
                          {(item) => (
                            <div class={`settings-banner ${item().kind}`} role="status">
                              <span>{item().text}</span>
                              <button
                                type="button"
                                class="icon"
                                aria-label={commonText.dismissNotice}
                                onClick={() => setLsNotice(key(), undefined)}
                              >
                                <X size={ICON_SIZE.sm} />
                              </button>
                            </div>
                          )}
                        </Show>

                        <Show
                          when={status()}
                          fallback={
                            <div class="ls-loading-state">
                              <Show when={loading()} fallback={<span>{zh.span8}</span>}>
                                <span class="spinner" />
                                <span>
                                  {zh.span9}
                                  {host().label}
                                  {zh.span10}
                                </span>
                              </Show>
                            </div>
                          }
                        >
                          {(st) => {
                            const activeSrc = () =>
                              st().customPath ? ("custom" as const) : unified().activeSource;
                            return (
                              <div class="ls-panel-body">
                                {/* Top Hero Status Card */}
                                <Show
                                  when={unified().hasReadyLs}
                                  fallback={
                                    <Show
                                      when={unified().unimportedCandidates.length > 0}
                                      fallback={
                                        <Show
                                          when={st().supported && unified().recommendedRelease}
                                          fallback={
                                            <div class="ls-hero-card is-warn">
                                              <div class="ls-hero-main">
                                                <AlertTriangle size={ICON_SIZE.lg} class="ls-hero-icon" />
                                                <div>
                                                  <strong>{zh.clientLsNeedSetupMissing}</strong>
                                                  <p>
                                                    {st().unsupportedReason ||
                                                      "当前平台暂不支持在线下载，请先安装官方 Antigravity 后点右上角刷新导入，或在下方高级选项中指定路径。"}
                                                  </p>
                                                  <span class="ls-hero-conn-hint" classList={{ "is-online": isHostOnline() }}>
                                                    {isHostOnline()
                                                      ? zh.lsStatusOnlineSwitchHint
                                                      : zh.lsStatusOfflineSwitchHint}
                                                  </span>
                                                </div>
                                              </div>
                                            </div>
                                          }
                                        >
                                          {(rec) => (
                                            <div class="ls-hero-card is-action">
                                              <div class="ls-hero-main">
                                                <Download size={ICON_SIZE.lg} class="ls-hero-icon" />
                                                <div>
                                                  <strong>{zh.lsHeroDownloadTitle(rec().version)}</strong>
                                                  <p>
                                                    本软件当前最高实测支持 v{unified().maxTestedVersion}，一键下载校验并自动启用。
                                                  </p>
                                                  <span class="ls-hero-conn-hint" classList={{ "is-online": isHostOnline() }}>
                                                    {isHostOnline()
                                                      ? zh.lsStatusOnlineSwitchHint
                                                      : zh.lsStatusOfflineSwitchHint}
                                                  </span>
                                                </div>
                                              </div>
                                              <button
                                                type="button"
                                                class="primary compact"
                                                disabled={!!busy()}
                                                onClick={() => void installLsRelease(alias(), rec(), true)}
                                              >
                                                <Download size={ICON_SIZE.sm} />
                                                {busy() === `install:${rec().version}`
                                                  ? zh.button4
                                                  : zh.lsHeroDownloadBtn(rec().version)}
                                              </button>
                                            </div>
                                          )}
                                        </Show>
                                      }
                                    >
                                      {(() => {
                                        const best = () => unified().unimportedCandidates[0];
                                        return (
                                          <div class="ls-hero-card is-action">
                                            <div class="ls-hero-main">
                                              <FolderInput size={ICON_SIZE.lg} class="ls-hero-icon" />
                                              <div>
                                                <strong>{zh.lsHeroImportTitle}</strong>
                                                <p>
                                                  检测到已安装 {best().label}
                                                  <Show when={best().matchedVersion}>
                                                    {(v) => `（${formatLsVersion(v())}）`}
                                                  </Show>
                                                  ，仅只读复制到 AntiCode 托管目录，免下载且不改动原官方客户端。
                                                </p>
                                                <span class="ls-hero-conn-hint" classList={{ "is-online": isHostOnline() }}>
                                                  {isHostOnline()
                                                    ? zh.lsStatusOnlineSwitchHint
                                                    : zh.lsStatusOfflineSwitchHint}
                                                </span>
                                              </div>
                                            </div>
                                            <button
                                              type="button"
                                              class="primary compact"
                                              disabled={!!busy()}
                                              onClick={() =>
                                                void importOfficialLs(
                                                  alias(),
                                                  best().path,
                                                  best().matchedVersion ?? null,
                                                  true,
                                                  best().sizeBytes,
                                                )
                                              }
                                            >
                                              <FolderInput size={ICON_SIZE.sm} />
                                              {busy() === `import:${best().path}`
                                                ? zh.lsOfficialCopying
                                                : zh.lsHeroImportBtn}
                                            </button>
                                          </div>
                                        );
                                      })()}
                                    </Show>
                                  }
                                >
                                  <div class="ls-hero-card is-ready">
                                    <div class="ls-hero-main">
                                      <CheckCircle2 size={ICON_SIZE.lg} class="ls-hero-icon" />
                                      <div>
                                        <div class="ls-hero-title-row">
                                          <strong>
                                            {zh.lsHeroReadyTitle} ·{" "}
                                            {st().customPath
                                              ? zh.formatLsVersion
                                              : unified().activeVersion
                                                ? formatLsVersion(unified().activeVersion!)
                                                : zh.strong}
                                          </strong>
                                          <Show when={activeSrc()}>
                                            {(src) => (
                                              <span class={`source-pill source-${src()}`}>
                                                {lsSourceLabel(src())}
                                              </span>
                                            )}
                                          </Show>
                                        </div>
                                        <p>
                                          <Show
                                            when={st().customPath}
                                            fallback={
                                              <>
                                                <Show when={unified().maxTestedVersion}>
                                                  {(maxVer) => `当前最高实测支持 v${maxVer()}。`}
                                                </Show>
                                                可在下方列表随时切换或回退版本。
                                              </>
                                            }
                                          >
                                            {(custom) => (
                                              <span title={custom()}>
                                                当前指向外部路径：{custom()}
                                              </span>
                                            )}
                                          </Show>
                                        </p>
                                        <span class="ls-hero-conn-hint" classList={{ "is-online": isHostOnline() }}>
                                          {isHostOnline()
                                            ? zh.lsStatusOnlineSwitchHint
                                            : zh.lsStatusOfflineSwitchHint}
                                        </span>
                                      </div>
                                    </div>
                                    <Show when={unified().canUpgradeToRecommended && unified().recommendedRelease}>
                                      {(rec) => {
                                        const activateTarget = () =>
                                          unified().primaryRows.find(
                                            (r) =>
                                              r.version === rec().version &&
                                              r.isInstalled &&
                                              r.activateTarget,
                                          )?.activateTarget ?? rec().version;
                                        return (
                                          <button
                                            type="button"
                                            class="primary compact"
                                            disabled={!!busy()}
                                            onClick={triggerUpgradeToRecommended}
                                          >
                                            <Download size={ICON_SIZE.sm} />
                                            {busy() === `install:${rec().version}`
                                              ? zh.button4
                                              : busy() === `activate:${rec().version}` ||
                                                  busy() === `activate:${activateTarget()}`
                                                ? zh.secondary13
                                                : zh.lsHeroUpgradeBtn(rec().version)}
                                          </button>
                                        );
                                      }}
                                    </Show>
                                  </div>
                                </Show>

                                {/* Live Install Progress */}
                                <Show when={progress()}>
                                  {(p) => (
                                    <div class="ls-progress-card" role="status" aria-live="polite">
                                      <div class="ls-progress-top">
                                        <strong>
                                          {stageLabel(p().stage)} v{p().version}
                                        </strong>
                                        <span class="ls-progress-metrics">
                                          {formatBytes(p().downloadedBytes)}
                                          <Show when={p().totalBytes}>
                                            {(total) => ` / ${formatBytes(total())}`}
                                          </Show>
                                          <Show when={p().percent != null}>
                                            {` (${Math.round(p().percent!)}%)`}
                                          </Show>
                                        </span>
                                      </div>
                                      <div class="ls-progress-track">
                                        <div
                                          class="ls-progress-fill"
                                          classList={{ indeterminate: p().percent == null && p().stage !== "done" }}
                                          style={{
                                            width:
                                              p().stage === "done"
                                                ? "100%"
                                                : p().percent != null
                                                  ? `${Math.min(100, Math.max(2, p().percent!))}%`
                                                  : "35%",
                                          }}
                                        />
                                      </div>
                                      <Show when={p().message}>
                                        <span class="ls-progress-msg">{p().message}</span>
                                      </Show>
                                    </div>
                                  )}
                                </Show>

                                {/* Unified Primary Version Selection List */}
                                <div class="ls-subblock">
                                  <div class="ls-subblock-head">
                                    <div>
                                      <h4>
                                        {zh.lsUnifiedSectionTitle}
                                        <Show when={unified().maxTestedVersion}>
                                          {(maxVer) => `（当前最高实测至 v${maxVer()}）`}
                                        </Show>
                                      </h4>
                                      <span class="ls-subblock-note">
                                        {st().supported
                                          ? zh.lsUnifiedSectionNoteSupported
                                          : st().unsupportedReason || zh.lsUnifiedSectionNoteUnsupported}
                                      </span>
                                    </div>
                                  </div>
                                  <Show
                                    when={unified().primaryRows.length > 0}
                                    fallback={<p class="ls-muted-empty">{zh.lsMutedEmpty}</p>}
                                  >
                                    <div class="ls-release-list">
                                      <For each={unified().primaryRows}>
                                        {(row) => {
                                          const rowTooltip = () =>
                                            row.path ||
                                            (row.executionId ? `Build ${row.executionId}` : undefined);
                                          const rowDesc = () => {
                                            if (row.isRecommended) return zh.lsRowDescRecommended;
                                            if (row.isVerified) return zh.lsRowDescVerified;
                                            return zh.lsRowDescInstalledOther;
                                          };
                                          return (
                                            <div
                                              class="ls-release-row"
                                              classList={{ active: row.isActive }}
                                              title={rowTooltip()}
                                            >
                                              <div class="ls-release-info">
                                                <div class="ls-release-title">
                                                  <strong>{row.displayName}</strong>
                                                  <Show when={row.isRecommended}>
                                                    <span class="pill-recommended">{zh.pillRecommended}</span>
                                                  </Show>
                                                  <Show
                                                    when={row.isActive}
                                                    fallback={
                                                      <Show when={row.isInstalled}>
                                                        <span class="pill-installed">{zh.pillInstalled2}</span>
                                                      </Show>
                                                    }
                                                  >
                                                    <span class="active-pill">
                                                      <CheckCircle2 size={ICON_SIZE.xs} />
                                                      当前使用中
                                                    </span>
                                                  </Show>
                                                  <Show when={row.source}>
                                                    {(src) => (
                                                      <span class={`source-pill source-${src()}`}>
                                                        {lsSourceLabel(src())}
                                                      </span>
                                                    )}
                                                  </Show>
                                                  <Show when={row.sizeBytes != null && row.sizeBytes > 0}>
                                                    <span class="ls-size-text">
                                                      {formatBytes(row.sizeBytes!)}
                                                    </span>
                                                  </Show>
                                                </div>
                                                <span class="ls-release-desc">{rowDesc()}</span>
                                              </div>
                                              <div class="ls-version-actions">
                                                <Show
                                                  when={row.isActive}
                                                  fallback={
                                                    <Show
                                                      when={row.isInstalled && row.activateTarget}
                                                      fallback={
                                                        <Show when={row.release}>
                                                          {(rel) => (
                                                            <button
                                                              type="button"
                                                              class="secondary compact"
                                                              disabled={!st().supported || !!busy()}
                                                              onClick={() =>
                                                                void installLsRelease(alias(), rel(), true)
                                                              }
                                                            >
                                                              <Download size={ICON_SIZE.xs} />
                                                              {busy() === `install:${rel().version}`
                                                                ? zh.button4
                                                                : zh.lsActionDownloadAndEnable}
                                                            </button>
                                                          )}
                                                        </Show>
                                                      }
                                                    >
                                                      {(target) => (
                                                        <>
                                                          <button
                                                            type="button"
                                                            class="secondary compact"
                                                            disabled={!!busy()}
                                                            onClick={() =>
                                                              void activateLsVersion(alias(), target())
                                                            }
                                                          >
                                                            {busy() === `activate:${target()}`
                                                              ? zh.secondary13
                                                              : zh.lsActionSwitchTo}
                                                          </button>
                                                          <button
                                                            type="button"
                                                            class="secondary compact danger-text"
                                                            disabled={!!busy()}
                                                            title={zh.secondary16(row.displayName)}
                                                            onClick={() =>
                                                              void uninstallLsVersion(alias(), target())
                                                            }
                                                          >
                                                            <Trash2 size={ICON_SIZE.xs} />
                                                            {busy() === `uninstall:${target()}`
                                                              ? zh.secondary17
                                                              : commonText.delete}
                                                          </button>
                                                        </>
                                                      )}
                                                    </Show>
                                                  }
                                                >
                                                  <span class="ls-in-use-tag">{zh.lsActionInUse}</span>
                                                </Show>
                                              </div>
                                            </div>
                                          );
                                        }}
                                      </For>
                                    </div>
                                  </Show>
                                </div>

                                {/* Official Reuse (No Download, Read-Only Copy) */}
                                <Show when={st().officialCandidates.length > 0}>
                                  <div class="ls-custom-section">
                                    <button
                                      type="button"
                                      class="ls-custom-toggle"
                                      aria-expanded={isOfficialImportExpanded()}
                                      onClick={() => {
                                        const next = !isOfficialImportExpanded();
                                        setOfficialImportTouched(true);
                                        setOfficialImportOpen(next);
                                      }}
                                    >
                                      <Show
                                        when={isOfficialImportExpanded()}
                                        fallback={<ChevronRight size={ICON_SIZE.sm} />}
                                      >
                                        <ChevronDown size={ICON_SIZE.sm} />
                                      </Show>
                                      <span>
                                        {host().kind === "local"
                                          ? zh.lsOfficialReuseTitleLocal
                                          : zh.lsOfficialReuseTitleRemote}
                                      </span>
                                      <span class="pill-installed">
                                        检测到 {st().officialCandidates.length} 个
                                      </span>
                                    </button>
                                    <Show when={isOfficialImportExpanded()}>
                                      <div class="ls-custom-body">
                                        <p>{zh.lsOfficialReuseExplain}</p>
                                        <div class="ls-candidate-list">
                                          <For each={st().officialCandidates}>
                                            {(cand) => (
                                              <div class="ls-candidate-row" title={cand.path}>
                                                <div class="ls-candidate-info">
                                                  <div class="ls-candidate-title">
                                                    <strong>{cand.label}</strong>
                                                    <Show when={cand.matchedVersion}>
                                                      {(ver) => (
                                                        <span class="pill-verified">
                                                          {formatLsVersion(ver())}
                                                        </span>
                                                      )}
                                                    </Show>
                                                    <Show when={cand.alreadyImported}>
                                                      <span class="pill-installed">
                                                        {zh.lsOfficialCopiedBadge}
                                                      </span>
                                                    </Show>
                                                    <span class="ls-size-text">
                                                      {formatBytes(cand.sizeBytes)}
                                                    </span>
                                                  </div>
                                                  <code class="ls-path-text" title={cand.path}>
                                                    {cand.path}
                                                  </code>
                                                </div>
                                                <button
                                                  type="button"
                                                  class="secondary compact"
                                                  disabled={!!busy()}
                                                  onClick={() =>
                                                    void importOfficialLs(
                                                      alias(),
                                                      cand.path,
                                                      cand.matchedVersion ?? null,
                                                      true,
                                                      cand.sizeBytes,
                                                    )
                                                  }
                                                >
                                                  <FolderInput size={ICON_SIZE.xs} />
                                                  {busy() === `import:${cand.path}`
                                                    ? zh.lsOfficialCopying
                                                    : cand.alreadyImported
                                                      ? zh.lsOfficialRecopy
                                                      : zh.lsOfficialCopyAndEnable}
                                                </button>
                                              </div>
                                            )}
                                          </For>
                                        </div>
                                      </div>
                                    </Show>
                                  </div>
                                </Show>

                                {/* Collapsible More Official Versions (Newer Untested & Older Legacy) */}
                                <div class="ls-custom-section">
                                  <button
                                    type="button"
                                    class="ls-custom-toggle"
                                    aria-expanded={moreReleasesOpen()}
                                    onClick={() => setMoreReleasesOpen(!moreReleasesOpen())}
                                  >
                                    <Show when={moreReleasesOpen()} fallback={<ChevronRight size={ICON_SIZE.sm} />}>
                                      <ChevronDown size={ICON_SIZE.sm} />
                                    </Show>
                                    <span>{zh.lsMoreVersionsTitle}</span>
                                    <Show when={unified().moreRows.length > 0}>
                                      <span class="pill-installed">
                                        {unified().moreRows.length} 个
                                      </span>
                                    </Show>
                                  </button>
                                  <Show when={moreReleasesOpen()}>
                                    <div class="ls-custom-body">
                                      <div class="ls-subblock-head ls-more-head">
                                        <span class="ls-subblock-note">
                                          {st().supported
                                            ? `高于 v${unified().maxTestedVersion || "当前"} 的官方新版尚未经本软件实测，历史旧版仅建议排障回退时使用`
                                            : "当前平台暂不支持在线拉取更多官方版本"}
                                        </span>
                                        <button
                                          type="button"
                                          class="secondary compact"
                                          disabled={!st().supported || fetchingReleases()}
                                          onClick={() => void fetchOfficialReleases()}
                                        >
                                          <RefreshCw
                                            size={ICON_SIZE.xs}
                                            classList={{ spin: fetchingReleases() }}
                                          />
                                          拉取官方版本列表
                                        </button>
                                      </div>
                                      <Show
                                        when={unified().moreRows.length > 0}
                                        fallback={
                                          <p class="ls-muted-empty">
                                            {st().supported
                                              ? "点击右上角「拉取官方版本列表」可查看官方最新发布版和历史旧版。"
                                              : st().unsupportedReason || zh.lsMutedEmpty3}
                                          </p>
                                        }
                                      >
                                        <div class="ls-release-list">
                                          <For each={visibleMoreRows()}>
                                            {(row) => (
                                              <div
                                                class="ls-release-row"
                                                title={row.executionId ? `Build ${row.executionId}` : undefined}
                                              >
                                                <div class="ls-release-info">
                                                  <div class="ls-release-title">
                                                    <strong>{row.displayName}</strong>
                                                    <Show
                                                      when={row.isNewerThanTested}
                                                      fallback={<span class="pill-installed">历史旧版</span>}
                                                    >
                                                      <span class="pill-experimental">官方新版（尚未实测）</span>
                                                    </Show>
                                                  </div>
                                                </div>
                                                <Show when={row.release}>
                                                  {(rel) => (
                                                    <button
                                                      type="button"
                                                      class="secondary compact"
                                                      disabled={!st().supported || !!busy()}
                                                      onClick={() =>
                                                        void installLsRelease(alias(), rel(), true)
                                                      }
                                                    >
                                                      <Download size={ICON_SIZE.xs} />
                                                      {busy() === `install:${rel().version}`
                                                        ? zh.button4
                                                        : zh.lsActionDownloadAndEnable}
                                                    </button>
                                                  )}
                                                </Show>
                                              </div>
                                            )}
                                          </For>
                                          <Show when={unified().moreRows.length > 5}>
                                            <button
                                              type="button"
                                              class="ls-more-toggle-btn"
                                              onClick={() => setShowAllOtherReleases(!showAllOtherReleases())}
                                            >
                                              {showAllOtherReleases()
                                                ? "收起旧版本列表"
                                                : `展开其余 ${unified().moreRows.length - 5} 个历史版本`}
                                            </button>
                                          </Show>
                                        </div>
                                      </Show>
                                    </div>
                                  </Show>
                                </div>

                                {/* Collapsible Advanced Custom Path & Managed Paths */}
                                <div class="ls-custom-section">
                                  <button
                                    type="button"
                                    class="ls-custom-toggle"
                                    aria-expanded={customPathOpen()}
                                    disabled={browsingLsPath()}
                                    onClick={() => {
                                      if (!browsingLsPath()) setCustomPathOpen(!customPathOpen());
                                    }}
                                  >
                                    <Show when={customPathOpen()} fallback={<ChevronRight size={ICON_SIZE.sm} />}>
                                      <ChevronDown size={ICON_SIZE.sm} />
                                    </Show>
                                    <span>{zh.lsCustomPathTitle}</span>
                                    <Show when={st().customPath}>
                                      <span class="pill-installed">{zh.pillInstalled3}</span>
                                    </Show>
                                  </button>
                                  <Show when={customPathOpen()}>
                                    <div class="ls-custom-body">
                                      <p>
                                        {zh.p7}
                                        <code>language_server</code>
                                        {zh.p8}
                                      </p>
                                      <p class="ls-custom-warning">{zh.lsCustomPathWarning}</p>
                                      <div class="ls-custom-row">
                                        <input
                                          ref={(el) => {
                                            customLsInputRef = el;
                                          }}
                                          placeholder="/path/to/language_server"
                                          value={customPathDraft()}
                                          onInput={(e) => setCustomPathDraft(e.currentTarget.value)}
                                        />
                                        <Show when={host().kind === "local"}>
                                          <button
                                            ref={(el) => {
                                              customLsBrowseBtnRef = el;
                                            }}
                                            type="button"
                                            class="secondary compact"
                                            title={nativeDialogAvailable ? undefined : commonText.browseDesktopOnly}
                                            disabled={!nativeDialogAvailable || busy() === "customPath" || browsingLsPath()}
                                            onClick={() => void handleBrowseCustomLsPath(alias())}
                                          >
                                            <FolderOpen size={ICON_SIZE.sm} />
                                            {commonText.browse}
                                          </button>
                                        </Show>
                                        <button
                                          type="button"
                                          class="primary compact"
                                          disabled={busy() === "customPath" || browsingLsPath()}
                                          onClick={() =>
                                            void saveCustomLsPath(alias(), customPathDraft().trim() || null)
                                          }
                                        >
                                          {commonText.save}
                                        </button>
                                        <button
                                          type="button"
                                          class="secondary compact"
                                          disabled={busy() === "customPath" || browsingLsPath() || !st().customPath}
                                          onClick={() => void saveCustomLsPath(alias(), null)}
                                        >
                                          {commonText.clear}
                                        </button>
                                      </div>

                                      <Show when={st().installed.length > 0}>
                                        <div class="ls-managed-paths">
                                          <span class="ls-managed-paths-label">{zh.lsManagedPathsTitle}</span>
                                          <div class="ls-managed-paths-list">
                                            <For each={st().installed}>
                                              {(item) => (
                                                <div class="ls-managed-path-item">
                                                  <span class="ls-managed-path-ver">
                                                    {formatInstalledDisplayName(item, st().officialCandidates)}
                                                    {" · "}
                                                    {lsSourceLabel(item.source)}
                                                  </span>
                                                  <code class="ls-path-text" title={item.path}>
                                                    {item.path}
                                                  </code>
                                                </div>
                                              )}
                                            </For>
                                          </div>
                                        </div>
                                      </Show>
                                    </div>
                                  </Show>
                                </div>
                              </div>
                            );
                          }}
                        </Show>
                      </div>
                    </Portal>
                  );
                }}
              </Show>
            </section>
          </Show>

          {/* TAB 2: SSH 密钥与指纹 */}
          <Show when={activeTab() === "ssh"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>{zh.span3}</h2>
                  <p>{zh.p9}</p>
                </div>
                <button
                  type="button"
                  class="secondary"
                  disabled={keyLoading() || knownLoading()}
                  onClick={() => void loadSshSecurityData()}
                >
                  <RefreshCw size={ICON_SIZE.sm} classList={{ spin: keyLoading() || knownLoading() }} />
                  {commonText.refresh}
                </button>
              </div>

              <Show when={sshTabError()}>
                <div class="settings-banner error" role="alert">
                  <span>{sshTabError()}</span>
                </div>
              </Show>

              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <KeyRound size={16} />
                    <div>
                      <h3>{zh.h32}</h3>
                      <p>{zh.p10}<code>~/.ssh/authorized_keys</code>{zh.p11}</p>
                    </div>
                  </div>
                  <div class="settings-card-actions">
                    <button
                      type="button"
                      class="secondary compact"
                      disabled={!publicKey()}
                      onClick={() => void copyAppPublicKey()}
                    >
                      <Show when={keyCopied()} fallback={<><Copy size={12} />{zh.secondary22}</>}>
                        <Check size={12} />{zh.secondary23}
                      </Show>
                    </button>
                    <button
                      type="button"
                      class="secondary compact danger-text"
                      disabled={regenerating()}
                      onClick={() => void regenerateAppKey()}
                    >
                      <RotateCcw size={12} classList={{ spin: regenerating() }} />
                      {regenerating() ? zh.secondary24 : zh.secondary25}
                    </button>
                  </div>
                </div>
                <pre class="pubkey-code large">
                  {keyLoading() ? zh.pubkeyCode : publicKey() || zh.pubkeyCode2}
                </pre>
                <div class="settings-card-footnote">
                  <ShieldCheck size={ICON_SIZE.sm} />
                  <span>{zh.span12}</span>
                </div>
              </div>

              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <ShieldCheck size={16} />
                    <div>
                      <h3>{zh.h33}</h3>
                      <p>{zh.p12}</p>
                    </div>
                  </div>
                  <span class="count">{knownHosts().length}{zh.count2}</span>
                </div>

                <Show
                  when={knownHosts().length > 0}
                  fallback={
                    <p class="ls-muted-empty">
                      {knownLoading() ? zh.lsMutedEmpty4 : zh.lsMutedEmpty5}
                    </p>
                  }
                >
                  <div class="known-hosts-table-wrap">
                    <table class="known-hosts-table">
                      <thead>
                        <tr>
                          <th>{zh.th}</th>
                          <th>{zh.th2}</th>
                          <th>{zh.th3}</th>
                          <th class="col-action">{zh.colAction}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={knownHosts()}>
                          {(record) => (
                            <tr>
                              <td>
                                <code>{record.endpoint}</code>
                              </td>
                              <td>
                                <span class="algo-pill">{record.algorithm}</span>
                              </td>
                              <td>
                                <code class="fp-cell" title={record.fingerprint}>
                                  {record.fingerprint}
                                </code>
                              </td>
                              <td class="col-action">
                                <button
                                  type="button"
                                  class="secondary compact danger-text"
                                  disabled={removingEndpoint() === record.endpoint}
                                  onClick={() => void removeKnownHost(record.endpoint)}
                                >
                                  <Trash2 size={12} />
                                  {zh.secondary26}
                                </button>
                              </td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </Show>
              </div>
            </section>
          </Show>

          {/* TAB 3: 对话与工作流 */}
          <Show when={activeTab() === "workflow"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>{zh.span4}</h2>
                  <p>{zh.p13}</p>
                </div>
                <Show when={settingsSavedHint()}>
                  <span class="saved-indicator">
                    <Check size={ICON_SIZE.sm} />
                    {settingsSavedHint()}
                  </span>
                </Show>
              </div>

              <Show when={settingsError()}>
                <div class="settings-banner error" role="alert">
                  <span>{settingsError()}</span>
                </div>
              </Show>

              {/* 对话与工作流核心偏好 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <MessageSquare size={16} />
                    <div>
                      <h3>{zh.h34}</h3>
                      <p>{zh.p14}</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong4}</strong>
                    <p>{zh.p15}</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel={zh.strong4}
                    value={props.settings.sendShortcut || "enter"}
                    options={SEND_SHORTCUT_OPTIONS}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ sendShortcut: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong5}</strong>
                    <p>{zh.p16}</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel={zh.strong5}
                    value={props.settings.defaultModel || ""}
                    options={defaultModelOptions()}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ defaultModel: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong6}</strong>
                    <p>{zh.p17}</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel={zh.strong6}
                    value={props.settings.defaultEffort || ""}
                    options={DEFAULT_EFFORT_OPTIONS}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ defaultEffort: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-row">
                    <div class="general-setting-info">
                      <strong>{zh.responseLanguageLabel}</strong>
                      <p>{zh.responseLanguageDesc}</p>
                    </div>
                    <CustomSelect
                      class="settings-select"
                      ariaLabel={zh.responseLanguageLabel}
                      value={responseLanguageSelectValue()}
                      options={RESPONSE_LANGUAGE_OPTIONS}
                      disabled={savingSettings()}
                      onChange={handleResponseLanguageSelect}
                    />
                  </div>
                  <Show when={showCustomResponseLangInput()}>
                    <div class="response-lang-custom-row">
                      <Input
                        ref={(el) => {
                          customResponseLangInputRef = el;
                        }}
                        size="md"
                        class="response-lang-custom-input"
                        aria-label={zh.responseLanguageCustomLabel}
                        placeholder={zh.responseLanguageCustomPlaceholder}
                        maxLength={MAX_RESPONSE_LANGUAGE_LENGTH}
                        value={customResponseLangDraft()}
                        disabled={savingSettings()}
                        onInput={(e) => setCustomResponseLangDraft(e.currentTarget.value)}
                        onBlur={() => commitCustomResponseLanguage()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !isCompositionKey(e)) {
                            e.preventDefault();
                            commitCustomResponseLanguage();
                            e.currentTarget.blur();
                          } else if (e.key === "Escape") {
                            const sel = responseLanguageSelection();
                            setCustomResponseLangDraft(sel.isCustom ? sel.normalized : "");
                            if (!sel.isCustom) setCustomResponseLangOpen(false);
                            e.currentTarget.blur();
                          }
                        }}
                      />
                      <p class="response-lang-custom-hint">{zh.responseLanguageCustomHint}</p>
                    </div>
                  </Show>
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong7}</strong>
                    <p>{zh.p18}</p>
                  </div>
                  <label class="switch" aria-label={zh.strong7}>
                    <input
                      type="checkbox"
                      checked={props.settings.showReplySuggestions ?? true}
                      disabled={savingSettings()}
                      onChange={(e) =>
                        void updateSettings({ showReplySuggestions: e.currentTarget.checked })
                      }
                    />
                    <span class="switch-slider" />
                  </label>
                </div>

                <Show when={props.settings.showReplySuggestions !== false}>
                  <div class="general-divider" />

                  <div class="general-setting-row">
                    <div class="general-setting-info">
                      <strong>{zh.replySuggestionSourceLabel}</strong>
                      <p>{zh.replySuggestionSourceDesc}</p>
                    </div>
                    <CustomSelect
                      class="settings-select"
                      ariaLabel={zh.replySuggestionSourceLabel}
                      value={normalizeReplySuggestionSource(props.settings.replySuggestionSource)}
                      options={REPLY_SUGGESTION_SOURCE_OPTIONS}
                      disabled={savingSettings()}
                      onChange={(value) =>
                        void updateSettings({
                          replySuggestionSource: normalizeReplySuggestionSource(value),
                        })
                      }
                    />
                  </div>
                </Show>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong8}</strong>
                    <p>{zh.p19}</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel={zh.strong8}
                    value={normalizeApprovalPolicy(props.settings.approvalPolicy, "ask")}
                    options={APPROVAL_POLICY_OPTIONS}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ approvalPolicy: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-row">
                    <div class="general-setting-info">
                      <strong>{zh.strong9}</strong>
                      <p>{zh.p20}</p>
                    </div>
                    <div class="general-preset-row" role="group" aria-label={zh.ariaLabel7}>
                      <For each={PASTE_COLLAPSE_PRESETS}>
                        {(preset) => (
                          <button
                            type="button"
                            class="general-preset-btn"
                            classList={{
                              active: (props.settings.pasteCollapseThreshold ?? 600) === preset.value,
                            }}
                            aria-pressed={(props.settings.pasteCollapseThreshold ?? 600) === preset.value}
                            disabled={savingSettings()}
                            onClick={() =>
                              void updateSettings({ pasteCollapseThreshold: preset.value })
                            }
                          >
                            {preset.label}
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                </div>
                <div class="general-divider" />
                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.draftStorage}</strong>
                    <p>{zh.draftStorageHint}</p>
                  </div>
                  <div class="general-setting-controls">
                    <label class="switch" aria-label={zh.draftStorage}>
                      <input
                        type="checkbox"
                        aria-label={zh.draftStorage}
                        checked={props.settings.persistComposerDrafts === true}
                        disabled={savingSettings()}
                        onChange={(event) =>
                          void updateSettings({ persistComposerDrafts: event.currentTarget.checked })
                        }
                      />
                      <span class="switch-slider" />
                    </label>
                    <button
                      type="button"
                      class="secondary compact"
                      onClick={() => void props.onClearComposerDrafts()}
                    >
                      {zh.clearComposerDrafts}
                    </button>
                  </div>
                </div>
              </div>

              {/* 上下文与缓存保护 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Flame size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.settingsSearchIndexTitle7}</h3>
                      <p>{zh.p34}</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong19}</strong>
                    <p>{zh.p35}</p>
                  </div>
                  <label class="switch" aria-label={zh.ariaLabel9}>
                    <input
                      type="checkbox"
                      checked={props.settings.cacheKeepaliveEnabled ?? false}
                      disabled={savingSettings()}
                      onChange={(e) =>
                        void updateSettings({ cacheKeepaliveEnabled: e.currentTarget.checked })
                      }
                    />
                    <span class="switch-slider" />
                  </label>
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-row">
                    <div class="general-setting-info">
                      <strong>{zh.strong20}</strong>
                      <p>{zh.p36}</p>
                    </div>
                    <div class="general-number-field">
                      <input
                        type="number"
                        min="0"
                        max="2000"
                        step="10"
                        aria-label={zh.ariaLabel10}
                        value={compactDraftK()}
                        disabled={savingSettings()}
                        onInput={(e) => setCompactDraftK(e.currentTarget.value)}
                        onBlur={commitCompactDraft}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitCompactDraft();
                        }}
                      />
                      <span class="general-number-unit">K tokens</span>
                    </div>
                  </div>
                  <div class="general-preset-row" role="group" aria-label={zh.ariaLabel11}>
                    <For each={AUTO_COMPACT_PRESETS}>
                      {(preset) => (
                        <button
                          type="button"
                          class="general-preset-btn"
                          classList={{ active: (props.settings.autoCompactTokens ?? 0) === preset.value }}
                          disabled={savingSettings()}
                          onClick={() => void updateSettings({ autoCompactTokens: preset.value })}
                        >
                          {preset.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong21}</strong>
                    <p>{zh.p37}</p>
                  </div>
                  <div class="general-range-control">
                    <input
                      type="range"
                      min="5"
                      max="50"
                      step="5"
                      aria-label={zh.ariaLabel12}
                      value={props.settings.lowQuotaAlertPercent ?? 15}
                      disabled={savingSettings()}
                      onChange={(e) =>
                        void updateSettings({
                          lowQuotaAlertPercent: Number.parseInt(e.currentTarget.value, 10) || 15,
                        })
                      }
                    />
                    <span class="general-range-badge">
                      {props.settings.lowQuotaAlertPercent ?? 15}%
                    </span>
                  </div>
                </div>

                <div class="general-divider" />

                <div class="general-setting-block">
                  <div class="general-setting-row">
                    <div class="general-setting-info">
                      <strong>{zh.strong22}</strong>
                      <p>{zh.p38}</p>
                    </div>
                    <div class="general-number-field">
                      <input
                        type="number"
                        min="0"
                        max="60"
                        step="1"
                        aria-label={zh.ariaLabel13}
                        value={stallDraftMin()}
                        disabled={savingSettings()}
                        onInput={(e) => setStallDraftMin(e.currentTarget.value)}
                        onBlur={commitStallDraft}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitStallDraft();
                        }}
                      />
                      <span class="general-number-unit">{zh.generalNumberUnit}</span>
                    </div>
                  </div>
                  <div class="general-preset-row" role="group" aria-label={zh.ariaLabel14}>
                    <For each={STALL_HINT_PRESETS}>
                      {(preset) => (
                        <button
                          type="button"
                          class="general-preset-btn"
                          classList={{ active: (props.settings.stallHintMinutes ?? 5) === preset.value }}
                          disabled={savingSettings()}
                          onClick={() => void updateSettings({ stallHintMinutes: preset.value })}
                        >
                          {preset.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </div>
            </section>
          </Show>

          {/* TAB: 桌面通知 */}
          <Show when={activeTab() === "notifications"}>
            <SettingsNotificationsTab
              settings={props.settings}
              savingSettings={savingSettings()}
              savedHint={settingsSavedHint()}
              error={settingsError()}
              onUpdateSettings={updateSettings}
            />
          </Show>

          {/* TAB 4: 外观与编辑器 */}
          <Show when={activeTab() === "appearance"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>{zh.spanAppearance}</h2>
                  <p>{zh.appearanceDesc}</p>
                </div>
                <Show when={settingsSavedHint()}>
                  <span class="saved-indicator">
                    <Check size={ICON_SIZE.sm} />
                    {settingsSavedHint()}
                  </span>
                </Show>
              </div>

              <Show when={settingsError()}>
                <div class="settings-banner error" role="alert">
                  <span>{settingsError()}</span>
                </div>
              </Show>

              {/* 外观 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Palette size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.h35}</h3>
                      <p>{zh.p21}</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong10}</strong>
                    <p>{zh.p22}</p>
                  </div>
                  <ThemeToggle variant="segmented" />
                </div>
              </div>

              {/* 主题与外观扩展（通用 appearance 类桌面插件入口） */}
              <div class="settings-card appearance-plugins-card" data-appearance-plugins-card="true">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Layers size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.appearancePluginsTitle}</h3>
                      <p>{zh.appearancePluginsDesc}</p>
                    </div>
                  </div>
                  <Show when={appearancePlugins().length > 0}>
                    <div class="settings-card-actions">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setActiveTab("plugins")}
                      >
                        <Box size={ICON_SIZE.xs} />
                        <span>{zh.appearancePluginsManageBtn}</span>
                      </Button>
                    </div>
                  </Show>
                </div>

                <Show
                  when={appearancePlugins().length > 0}
                  fallback={
                    <div
                      class="general-setting-row appearance-plugins-empty"
                      data-appearance-plugins-empty="true"
                    >
                      <div class="general-setting-info">
                        <strong>
                          {inactiveAppearancePlugins().length > 0
                            ? zh.appearancePluginsInactiveTitle
                            : zh.appearancePluginsEmptyTitle}
                        </strong>
                        <p>
                          {inactiveAppearancePlugins().length > 0
                            ? zh.appearancePluginsInactiveDesc
                            : zh.appearancePluginsEmptyDesc}
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        size="md"
                        onClick={() => setActiveTab("plugins")}
                      >
                        <Box size={ICON_SIZE.sm} />
                        <span>{zh.appearancePluginsGoBtn}</span>
                      </Button>
                    </div>
                  }
                >
                  <div class="appearance-plugins-list">
                    <For each={appearancePlugins()}>
                      {(plugin, index) => (
                        <div
                          class="appearance-plugin-item"
                          classList={{ "has-divider": index() > 0 }}
                          data-appearance-plugin-id={plugin.id}
                        >
                          <Show when={appearancePlugins().length > 1}>
                            <div class="appearance-plugin-item-head">
                              <strong class="appearance-plugin-item-name">
                                {plugin.name || plugin.id}
                              </strong>
                              <span class="appearance-plugin-item-version">
                                v{plugin.version}
                              </span>
                            </div>
                          </Show>
                          <SlotHost
                            slotId="settings.panel"
                            pluginId={plugin.id}
                            class="appearance-plugin-panel-host"
                          />
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              {/* 代码字体与终端配置 */}
              <SettingsEditorTerminalCards
                settings={props.settings}
                savingSettings={savingSettings()}
                onUpdateSettings={updateSettings}
              />
            </section>
          </Show>

          {/* TAB 4: 自定义扩展 */}
          <Show when={activeTab() === "extensions"}>
            <SettingsExtensionsTab
              hosts={props.hosts}
              defaultHost={props.activeHost || props.settings.defaultTarget || "local"}
              searchQuery={settingsSearch()}
              focus={props.extensionsFocus}
              onConsumeFocus={props.onConsumeExtensionsFocus}
            />
          </Show>

          {/* TAB 5: 桌面插件 */}
          <Show when={activeTab() === "plugins"}>
            <SettingsPluginsTab searchQuery={settingsSearch()} />
          </Show>

          {/* TAB 6: 手机互联 */}
          <Show when={activeTab() === "mobile_link"}>
            <SettingsMobileLinkTab
              searchQuery={settingsSearch()}
              onConnectedCountChange={setMobileConnectedCount}
            />
          </Show>

          {/* TAB 7: 远程电脑 */}
          <Show when={activeTab() === "remote_workspace"}>
            <SettingsRemoteWorkspaceTab
              searchQuery={settingsSearch()}
              onRemoteConnectionChanged={props.onRemoteConnectionChanged}
              onBackToWorkspace={props.onBack}
            />
          </Show>

          {/* TAB 8: 内置浏览器 */}
          <Show when={activeTab() === "browser"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>{zh.spanBrowser}</h2>
                  <p>{zh.browserSettingsDesc}</p>
                </div>
                <Show when={settingsSavedHint()}>
                  <span class="saved-indicator">
                    <Check size={ICON_SIZE.sm} />
                    {settingsSavedHint()}
                  </span>
                </Show>
              </div>

              <Show when={settingsError()}>
                <div class="settings-banner error" role="alert">
                  <span>{settingsError()}</span>
                </div>
              </Show>

              {/* 分区 1：浏览引擎（原生 vs Chrome 切换） */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Globe size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.browserEngineSectionTitle}</h3>
                      <p>{zh.browserEngineSectionDesc}</p>
                    </div>
                  </div>
                </div>

                <Show when={remoteSession()?.connected}>
                  <p class="settings-browser-feedback" role="status">
                    {zh.browserEngineRemoteAutoNotice(remoteSession()!.hostName)}
                  </p>
                </Show>

                <div class="data-dir-options" role="radiogroup" aria-label={zh.browserEngineRadioAria}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={effectiveBrowserEngineMode() === "native"}
                    class="data-dir-option"
                    classList={{ active: effectiveBrowserEngineMode() === "native" }}
                    disabled={
                      savingSettings() ||
                      browserBusy() === "engine" ||
                      browserEngineStatus()?.nativeSupported === false
                    }
                    onClick={() => void handleSwitchBrowserEngine("native")}
                  >
                    <div class="data-dir-option-head">
                      <strong>{zh.browserEngineNativeTitle}</strong>
                      <Show
                        when={browserEngineStatus()?.nativeSupported !== false}
                        fallback={<Badge tone="warn">{zh.browserEngineNativeUnsupportedBadge}</Badge>}
                      >
                        <Badge tone={effectiveBrowserEngineMode() === "native" ? "success" : "muted"}>
                          {zh.browserEngineNativeReady(
                            browserEngineStatus()?.nativeEngineLabel || browserZh.engineNativeShort,
                          )}
                        </Badge>
                      </Show>
                    </div>
                    <span>
                      {browserEngineStatus()?.nativeSupported === false
                        ? zh.browserEngineNativeUnsupported
                        : zh.browserEngineNativeDesc}
                    </span>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={effectiveBrowserEngineMode() === "chrome"}
                    class="data-dir-option"
                    classList={{ active: effectiveBrowserEngineMode() === "chrome" }}
                    disabled={savingSettings() || browserBusy() === "engine"}
                    onClick={() => void handleSwitchBrowserEngine("chrome")}
                  >
                    <div class="data-dir-option-head">
                      <strong>{zh.browserEngineChromeTitle}</strong>
                      <Show
                        when={browserStatus()?.installed || browserEngineStatus()?.chromeInstalled}
                        fallback={<Badge tone="muted">{zh.browserEngineChromeMissingBadge}</Badge>}
                      >
                        <Badge tone="success">
                          {zh.browserEngineChromeInstalledBadge(browserStatus()?.version)}
                        </Badge>
                      </Show>
                    </div>
                    <span>{zh.browserEngineChromeDesc}</span>
                  </button>
                </div>

                <Show when={browserEngineFeedback()}>
                  {(fb) => (
                    <p
                      class="settings-browser-feedback"
                      classList={{
                        "is-success": fb().kind === "success",
                        "is-error": fb().kind === "error",
                      }}
                      role={fb().kind === "error" ? "alert" : "status"}
                    >
                      {fb().text}
                    </p>
                  )}
                </Show>
              </div>

              {/* 分区 2：Chrome 调试内核（下载、镜像源与自定义路径） */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Download size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.browserRuntimeSectionTitle}</h3>
                      <p>{zh.browserRuntimeSectionDesc}</p>
                    </div>
                  </div>
                </div>

                <Show
                  when={browserStatus()?.installed}
                  fallback={
                    <BrowserRuntimeSetupCard
                      embedded={true}
                      status={browserStatus()}
                      probing={browserProbing()}
                      error={browserRuntimeErr()}
                      remoteHostName={remoteSession()?.connected ? remoteSession()!.hostName : null}
                      mirrorMode={normalizeBrowserMirrorMode(props.settings.browserMirrorMode)}
                      customMirrorBase={props.settings.browserCustomMirrorBase ?? ""}
                      downloadProxy={props.settings.browserDownloadProxy ?? ""}
                      onSaveMirrorPrefs={(patch) => void handleSaveBrowserMirrorPrefs(patch)}
                      onRefreshStatus={refreshBrowserSettingsStatus}
                      onInstalled={async (updated) => {
                        setBrowserStatus(updated);
                        await refreshBrowserSettingsStatus();
                      }}
                    />
                  }
                >
                  <div class="settings-browser-installed-card">
                    <div class="settings-browser-installed-head">
                      <div class="settings-browser-installed-meta">
                        <CheckCircle2 size={ICON_SIZE.sm} class="settings-browser-installed-icon" />
                        <strong>{zh.browserRuntimeInstalledTitle}</strong>
                        <Show when={browserStatus()?.version}>
                          {(ver) => <Badge tone="success">v{ver()}</Badge>}
                        </Show>
                        <Badge tone="muted">
                          {browserStatus()?.source === "custom"
                            ? zh.browserRuntimeSourceCustom
                            : zh.browserRuntimeSourceManaged}
                        </Badge>
                        <Show when={browserStatus()?.sizeBytes}>
                          {(sz) => <Badge tone="muted">{formatBytes(sz())}</Badge>}
                        </Show>
                        <Show when={browserStatus()?.platform}>
                          {(plat) => <Badge tone="muted">{formatBrowserPlatformLabel(plat())}</Badge>}
                        </Show>
                        <Show when={remoteSession()?.connected}>
                          <Badge tone="accent">
                            {zh.browserCustomPathRemoteScope(remoteSession()!.hostName)}
                          </Badge>
                        </Show>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={browserProbing()}
                        disabled={browserProbing() || browserBusy() !== null}
                        onClick={() => void refreshBrowserSettingsStatus()}
                      >
                        <RefreshCw size={ICON_SIZE.xs} />
                        {browserZh.setupRecheckBtn}
                      </Button>
                    </div>
                    <Show when={browserStatus()?.executablePath}>
                      {(exePath) => (
                        <code class="settings-browser-exe-path" title={exePath()}>
                          {exePath()}
                        </code>
                      )}
                    </Show>

                    <div class="settings-browser-mirror-fold">
                      <button
                        type="button"
                        class="brs-advanced-toggle"
                        aria-expanded={browserMirrorFoldOpen()}
                        onClick={() => setBrowserMirrorFoldOpen((v) => !v)}
                      >
                        <Show when={browserMirrorFoldOpen()} fallback={<ChevronRight size={ICON_SIZE.xs} />}>
                          <ChevronDown size={ICON_SIZE.xs} />
                        </Show>
                        <span>{zh.browserRuntimeMirrorToggle}</span>
                      </button>
                      <Show when={browserMirrorFoldOpen()}>
                        <div class="brs-advanced-fields">
                          <div class="brs-mirror-block">
                            <span class="brs-mirror-label">{browserZh.setupMirrorLabel}</span>
                            <div
                              class="brs-mirror-pills"
                              role="radiogroup"
                              aria-label={browserZh.setupMirrorLabel}
                            >
                              <For
                                each={[
                                  { value: "auto" as const, label: browserZh.setupMirrorAuto },
                                  { value: "npmmirror" as const, label: browserZh.setupMirrorNpmmirror },
                                  { value: "official" as const, label: browserZh.setupMirrorOfficial },
                                  { value: "custom" as const, label: browserZh.setupMirrorCustom },
                                ]}
                              >
                                {(opt) => (
                                  <button
                                    type="button"
                                    role="radio"
                                    aria-checked={browserMirrorDraft() === opt.value}
                                    class="brs-mirror-btn"
                                    classList={{ "is-active": browserMirrorDraft() === opt.value }}
                                    disabled={savingSettings() || browserBusy() !== null}
                                    onClick={() => setBrowserMirrorDraft(opt.value)}
                                  >
                                    {opt.label}
                                  </button>
                                )}
                              </For>
                            </div>
                          </div>
                          <Field
                            label={browserZh.setupCustomMirrorLabel}
                            hint={browserZh.setupCustomMirrorHint}
                            error={
                              !browserMirrorValidation().valid
                                ? "请输入有效的 http:// 或 https:// 地址"
                                : undefined
                            }
                          >
                            <Input
                              size="sm"
                              placeholder={browserZh.setupCustomMirrorPlaceholder}
                              value={browserCustomMirrorDraft()}
                              invalid={!browserMirrorValidation().valid}
                              disabled={savingSettings() || browserBusy() !== null}
                              onInput={(e) => setBrowserCustomMirrorDraft(e.currentTarget.value)}
                            />
                          </Field>
                          <Field
                            label={browserZh.setupProxyLabel}
                            hint={browserZh.setupProxyHint}
                            error={
                              !browserProxyValidation().valid
                                ? "仅支持 http://、https://、socks5:// 或 socks5h://"
                                : undefined
                            }
                          >
                            <Input
                              size="sm"
                              placeholder={browserZh.setupProxyPlaceholder}
                              value={browserDownloadProxyDraft()}
                              invalid={!browserProxyValidation().valid}
                              disabled={savingSettings() || browserBusy() !== null}
                              onInput={(e) => setBrowserDownloadProxyDraft(e.currentTarget.value)}
                            />
                          </Field>
                          <div class="settings-browser-mirror-actions">
                            <Button
                              variant="primary"
                              size="sm"
                              loading={browserBusy() === "mirror"}
                              disabled={
                                savingSettings() ||
                                browserBusy() !== null ||
                                !browserMirrorValidation().valid ||
                                !browserProxyValidation().valid
                              }
                              onClick={() => void handleSaveBrowserMirrorPrefs()}
                            >
                              {commonText.save}
                            </Button>
                          </div>
                        </div>
                      </Show>
                    </div>
                  </div>
                </Show>

                <div class="general-divider" />

                <div class="general-setting-row settings-browser-row" id="settings-browser-custom-path">
                  <div class="general-setting-info">
                    <div class="settings-browser-heading">
                      <strong>{zh.browserCustomPathLabel}</strong>
                      <Show
                        when={(props.settings.browserCustomExecutablePath ?? "").trim()}
                        fallback={
                          <Badge tone="muted">{zh.browserCustomPathBadgeDefault}</Badge>
                        }
                      >
                        <Badge
                          tone={
                            browserStatus()?.customPathValid === false ? "danger" : "success"
                          }
                        >
                          {browserStatus()?.customPathValid === false
                            ? zh.browserCustomPathBadgeInvalid
                            : zh.browserCustomPathBadgeCustom}
                        </Badge>
                      </Show>
                      <Show when={remoteSession()?.connected}>
                        <Badge tone="accent">
                          {zh.browserCustomPathRemoteScope(remoteSession()!.hostName)}
                        </Badge>
                      </Show>
                    </div>
                    <p>{zh.browserCustomPathDesc}</p>
                    <Show when={browserPathErr()}>
                      {(msg) => (
                        <p class="settings-browser-feedback is-error" role="alert">
                          {msg()}
                        </p>
                      )}
                    </Show>
                    <Show when={browserPathNotice() && !browserPathErr()}>
                      {(msg) => (
                        <p class="settings-browser-feedback is-success" role="status">
                          {msg()}
                        </p>
                      )}
                    </Show>
                  </div>
                  <div class="settings-browser-path-controls">
                    <Input
                      size="md"
                      class="settings-browser-path-input"
                      aria-label={zh.browserCustomPathLabel}
                      placeholder={platformBrowserExecutablePlaceholder(hostPlatform)}
                      value={browserPathDraft()}
                      disabled={savingSettings() || browserBusy() !== null}
                      onInput={(e) => {
                        setBrowserPathDraft(e.currentTarget.value);
                        if (browserPathErr()) setBrowserPathErr("");
                      }}
                    />
                    <Show when={!remoteSession()?.connected}>
                      <Button
                        variant="secondary"
                        size="md"
                        title={nativeDialogAvailable ? undefined : commonText.browseDesktopOnly}
                        disabled={!nativeDialogAvailable || browserBusy() !== null}
                        loading={browserBusy() === "browse"}
                        onClick={() => void handleBrowseCustomBrowserPath()}
                      >
                        <FolderOpen size={ICON_SIZE.sm} />
                        {commonText.browse}
                      </Button>
                    </Show>
                    <Button
                      variant="primary"
                      size="md"
                      loading={browserBusy() === "save"}
                      disabled={savingSettings() || browserBusy() !== null}
                      onClick={() => void handleSaveCustomBrowserPath(browserPathDraft())}
                    >
                      {commonText.save}
                    </Button>
                    <Show when={(props.settings.browserCustomExecutablePath ?? "").trim()}>
                      <Button
                        variant="ghost"
                        size="md"
                        disabled={savingSettings() || browserBusy() !== null}
                        onClick={() => void handleSaveCustomBrowserPath(null)}
                      >
                        {commonText.clear}
                      </Button>
                    </Show>
                  </div>
                </div>
              </div>

              {/* 分区 3：缓存与浏览数据 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <HardDrive size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.browserDataSectionTitle}</h3>
                      <p>{zh.browserDataSectionDesc}</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.browserDataLabel}</strong>
                    <p>{zh.browserDataDesc}</p>
                    <Show when={browserDataErr()}>
                      {(msg) => (
                        <p class="settings-browser-feedback is-error" role="alert">
                          {msg()}
                        </p>
                      )}
                    </Show>
                    <Show when={browserDataNotice() && !browserDataErr()}>
                      {(msg) => (
                        <p class="settings-browser-feedback is-success" role="status">
                          {msg()}
                        </p>
                      )}
                    </Show>
                  </div>
                  <div class="settings-browser-data-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={browserBusy() === "cache"}
                      disabled={browserBusy() !== null}
                      onClick={() => void handleBrowserProfileClear("cache")}
                    >
                      {zh.browserClearCacheBtn}
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      loading={browserBusy() === "reset"}
                      disabled={browserBusy() !== null}
                      onClick={() => void handleBrowserProfileClear("all")}
                    >
                      <Trash2 size={ICON_SIZE.xs} />
                      {zh.browserResetProfileBtn}
                    </Button>
                  </div>
                </div>
              </div>
            </section>
          </Show>

          {/* TAB 8: 运行诊断 */}
          <Show when={activeTab() === "diagnostics"}>
            <section class="settings-section settings-section-wide">
              <div class="settings-section-head">
                <div>
                  <h2>{zh.diagnosticsTitle}</h2>
                  <p>{zh.diagnosticsDesc}</p>
                </div>
                <div class="settings-head-actions">
                  <CustomSelect
                    class="settings-select compact"
                    ariaLabel={zh.diagnosticsHostAria}
                    value={diagHostAlias()}
                    options={diagHostOptions()}
                    disabled={props.hosts.length === 0}
                    onChange={(val) => setDiagHostAlias(val)}
                  />
                </div>
              </div>

              <Show
                when={props.hosts.length > 0}
                fallback={
                  <div class="settings-empty-card">
                    <Stethoscope size={ICON_SIZE.lg} />
                    <p>{zh.diagnosticsEmptyHost}</p>
                  </div>
                }
              >
                <DiagnosticsPanel
                  visible={activeTab() === "diagnostics"}
                  mode="panel"
                  embeddedInSettings={true}
                  host={diagHostAlias()}
                  hostLabel={selectedDiagHost()?.label}
                  online={selectedDiagOnline()}
                  activeStreams={props.activeStreamCount ?? 0}
                  onConnect={() => {
                    const alias = diagHostAlias();
                    if (alias) void props.onConnect(alias);
                  }}
                  onOpenConversation={
                    props.onOpenConversation
                      ? (cascadeId) => {
                          const alias = diagHostAlias();
                          if (alias) void props.onOpenConversation?.(alias, cascadeId);
                        }
                      : undefined
                  }
                  onLsRestarted={(host) => void props.onLsRestarted?.(host)}
                />
              </Show>
            </section>
          </Show>

          {/* TAB 10: 桌面与更新 */}
          <Show when={activeTab() === "desktop_update"}>
            <section class="settings-section">
              <div class="settings-section-head">
                <div>
                  <h2>{zh.spanDesktopUpdate}</h2>
                  <p>{zh.desktopUpdateDesc}</p>
                </div>
                <Show when={settingsSavedHint()}>
                  <span class="saved-indicator">
                    <Check size={ICON_SIZE.sm} />
                    {settingsSavedHint()}
                  </span>
                </Show>
              </div>

              <Show when={settingsError()}>
                <div class="settings-banner error" role="alert">
                  <span>{settingsError()}</span>
                </div>
              </Show>

              {/* 外部编辑器、桌面通知与托盘 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Code2 size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.h36}</h3>
                      <p>{zh.p31}</p>
                    </div>
                  </div>
                </div>

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong17}</strong>
                    <p>{zh.p32}</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel={zh.strong17}
                    value={props.settings.externalEditor || "auto"}
                    options={EXTERNAL_EDITOR_OPTIONS}
                    disabled={savingSettings()}
                    onChange={(value) => void updateSettings({ externalEditor: value })}
                  />
                </div>

                <div class="general-divider" />

                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.strong18}</strong>
                    <p>{zh.p33}</p>
                  </div>
                  <label class="switch" aria-label={zh.strong18}>
                    <input
                      type="checkbox"
                      checked={props.settings.minimizeToTray ?? false}
                      disabled={savingSettings()}
                      onChange={(e) =>
                        void updateSettings({ minimizeToTray: e.currentTarget.checked })
                      }
                    />
                    <span class="switch-slider" />
                  </label>
                </div>
              </div>

              {/* 已隐藏项目管理 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <EyeOff size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.h37}</h3>
                      <p>{zh.p39}</p>
                    </div>
                  </div>
                  <span class="count">{totalHiddenProjects()}{zh.count3}</span>
                </div>

                <Show
                  when={hiddenProjectGroups().length > 0}
                  fallback={
                    <p class="ls-muted-empty">
                      {zh.lsMutedEmpty6}
                    </p>
                  }
                >
                  <div class="hidden-projects-groups">
                    <For each={hiddenProjectGroups()}>
                      {(group) => (
                        <div class="hidden-project-group">
                          <div class="hidden-project-group-head">
                            <div class="hidden-project-host">
                              <HostKindIcon kind={group.kind} size={ICON_SIZE.sm} />
                              <strong>{group.label}</strong>
                              <Show when={group.knownHost}>
                                <span class={`kind-pill kind-${group.kind}`}>
                                  {hostKindLabel(group.kind)}
                                </span>
                              </Show>
                              <span class="count">{group.paths.length}{zh.count4}</span>
                            </div>
                            <Show when={group.paths.length > 1}>
                              <button
                                type="button"
                                class="secondary compact"
                                disabled={savingSettings()}
                                onClick={() => void restoreAllHiddenProjectsForHost(group.alias)}
                              >
                                <Eye size={ICON_SIZE.xs} />
                                {zh.secondary27}
                              </button>
                            </Show>
                          </div>
                          <div class="hidden-project-list">
                            <For each={group.paths}>
                              {(projectPath) => (
                                <div class="hidden-project-row">
                                  <code class="hidden-project-path" title={projectPath}>
                                    {projectPath}
                                  </code>
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    disabled={savingSettings()}
                                    onClick={() => void restoreHiddenProject(group.alias, projectPath)}
                                  >
                                    <Eye size={ICON_SIZE.xs} />
                                    {zh.secondary28}
                                  </button>
                                </div>
                              )}
                            </For>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              {/* 应用版本与更新 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Download size={ICON_SIZE.md} />
                    <div>
                      <h3>{zh.h38}</h3>
                      <p>{zh.p40}</p>
                    </div>
                  </div>
                </div>
                <div class="general-setting-row">
                  <div class="general-setting-info">
                    <strong>{zh.updateChannelLabel}</strong>
                    <p>{zh.updateChannelDesc}</p>
                  </div>
                  <CustomSelect
                    class="settings-select"
                    ariaLabel={zh.updateChannelLabel}
                    value={currentLocalUpdateChannel()}
                    options={UPDATE_CHANNEL_OPTIONS}
                    disabled={isSavingUpdateChannel() || isAppUpdaterInstalling()}
                    onChange={(value) => {
                      const next = normalizeUpdateChannel(value);
                      if (next === currentLocalUpdateChannel()) return;
                      void switchLocalUpdateChannel(next);
                    }}
                  />
                </div>
                <div class="general-divider" />
                <AppUpdater
                  variant="panel"
                  autoCheck={false}
                  channel={currentLocalUpdateChannel()}
                />
              </div>
            </section>
          </Show>

          {/* TAB 11: 快捷键与数据 */}
          <Show when={activeTab() === "shortcuts_data"}>
            <SettingsShortcutsDataTab
              settings={props.settings}
              savingSettings={savingSettings()}
              onUpdateSettings={updateSettings}
              searchQuery={settingsSearch()}
            />
          </Show>
        </div>
      </div>
    </div>
  );
}
