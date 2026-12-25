import { Channel, invoke } from "../lib/backend";
import { macDragRegion } from "../lib/platform";
import {
  AlertTriangle,
  ArrowLeft,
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
  HardDrive,
  Keyboard,
  KeyRound,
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
  Trash2,
  Unplug,
  Wrench,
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
  effectiveDataDirMode,
  formatBytes,
  hostEndpointSummary,
  hostKindLabel,
  normalizeUpdateChannel,
  type AppSettings,
  type DataDirMode,
  type Host,
  type HostSessionState,
  type InstalledLsVersion,
  type KnownHostRecord,
  type LsInstallProgress,
  type LsReleaseItem,
  type LsStatus,
  type OfficialConflict,
  type TargetKind,
  type UserQuotaSummary,
} from "../types";
import { AppUpdater, isAppUpdaterInstalling, recheckUpdatesForChannel } from "./AppUpdater";
import type { ComposerModel } from "./ChatComposer";
import { askConfirm } from "./ConfirmDialog";
import { CustomSelect } from "./CustomSelect";
import { SettingsEditorTerminalCards } from "./SettingsEditorTerminalCards";
import { SettingsExtensionsTab } from "./SettingsExtensionsTab";
import { SettingsMobileLinkTab } from "./SettingsMobileLinkTab";
import { SettingsPluginsTab } from "./SettingsPluginsTab";
import { SettingsRemoteWorkspaceTab } from "./SettingsRemoteWorkspaceTab";
import { remoteSession } from "../lib/backend";
import { SettingsShortcutsDataTab } from "./SettingsShortcutsDataTab";
import { pluginHost } from "../plugins/host";
import { ThemeToggle } from "./ThemeToggle";
import { ICON_SIZE } from "./ui";
import "./SettingsView.css";
import { settingsViewText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import { isCompositionKey } from "../lib/composerKeyboard";
import { hostKey } from "../lib/hostKey";
import { isNativeDialogAvailable, pickLocalFile } from "../lib/nativeDialog";
import {
  captureOverlayTrigger,
  isTopmostModal,
  restoreOverlayFocus,
  trapOverlayTab,
  type FocusTarget,
} from "../lib/overlayFocus";


export type ExtendedAppSettings = AppSettings;

type SettingsTab =
  | "clients"
  | "ssh"
  | "workflow"
  | "extensions"
  | "plugins"
  | "mobile_link"
  | "remote_workspace"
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
  { id: "ssh", tab: "ssh", title: zh.settingsSearchIndexTitle2, keywords: zh.settingsSearchIndexKeywords2 },
  { id: "workflow-chat", tab: "workflow", title: zh.settingsSearchIndexTitle3, keywords: zh.settingsSearchIndexKeywords3 },
  { id: "workflow-theme", tab: "workflow", title: zh.settingsSearchIndexTitle4, keywords: zh.settingsSearchIndexKeywords4 },
  { id: "workflow-code-font", tab: "workflow", title: zh.settingsSearchIndexTitleCodeFont, keywords: zh.settingsSearchIndexKeywordsCodeFont },
  { id: "workflow-terminal", tab: "workflow", title: zh.settingsSearchIndexTitleTerminal, keywords: zh.settingsSearchIndexKeywordsTerminal },
  { id: "workflow-startup", tab: "workflow", title: zh.settingsSearchIndexTitle5, keywords: zh.settingsSearchIndexKeywords5 },
  { id: "workflow-editor", tab: "workflow", title: zh.settingsSearchIndexTitle6, keywords: zh.settingsSearchIndexKeywords6 },
  { id: "workflow-cache", tab: "workflow", title: zh.settingsSearchIndexTitle7, keywords: zh.settingsSearchIndexKeywords7 },
  { id: "workflow-hidden", tab: "workflow", title: zh.settingsSearchIndexTitle8, keywords: zh.settingsSearchIndexKeywords8 },
  { id: "ext-mcp", tab: "extensions", title: zh.settingsSearchIndexTitle9, keywords: zh.settingsSearchIndexKeywords9 },
  { id: "ext-rules", tab: "extensions", title: "Rules / Skills / Workflows / GEMINI.md", keywords: zh.settingsSearchIndexKeywords10 },
  { id: "desktop-plugins", tab: "plugins", title: zh.settingsSearchIndexTitlePlugins, keywords: zh.settingsSearchIndexKeywordsPlugins },
  { id: "mobile-link", tab: "mobile_link", title: zh.settingsSearchIndexTitleMobileLink, keywords: zh.settingsSearchIndexKeywordsMobileLink },
  { id: "remote-workspace", tab: "remote_workspace", title: zh.settingsSearchIndexTitleRemoteWorkspace, keywords: zh.settingsSearchIndexKeywordsRemoteWorkspace },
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

const formatLsVersion = (version: string): string => {
  if (version === "custom") return zh.formatLsVersion;
  return /^\d/.test(version) ? `v${version}` : version;
};

const compareSemverDesc = (a: string, b: string): number => {
  const pa = a.replace(/^v/i, "").split(".").map((s) => Number.parseInt(s, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((s) => Number.parseInt(s, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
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

const resolveImportedMatchedVersion = (
  item: InstalledLsVersion,
  candidates: readonly { matchedVersion?: string | null; sizeBytes: number; alreadyImported?: boolean }[],
): string | null => {
  if (/^\d/.test(item.version)) return item.version;
  if (!item.version.startsWith("imported-")) return null;
  const importedCands = candidates.filter((c) => c.alreadyImported && c.matchedVersion);
  const exactSize = importedCands.find((c) => c.sizeBytes === item.sizeBytes);
  if (exactSize?.matchedVersion) return exactSize.matchedVersion;
  if (importedCands.length === 1 && importedCands[0].matchedVersion) {
    return importedCands[0].matchedVersion;
  }
  return null;
};

const formatInstalledDisplayName = (
  item: InstalledLsVersion,
  candidates: readonly { matchedVersion?: string | null; sizeBytes: number; alreadyImported?: boolean }[],
): string => {
  const matched = resolveImportedMatchedVersion(item, candidates);
  if (matched) return formatLsVersion(matched);
  return formatLsVersion(item.version);
};

const sourceLabel = (source: InstalledLsVersion["source"]): string => {
  switch (source) {
    case "managed":
      return zh.sourceLabel;
    case "imported":
      return zh.sourceLabel2;
    case "custom":
      return commonText.custom;
  }
};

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
  onBack: () => void;
  onOpenWorkspace: (alias: string) => void;
  onConnect: (alias: string, options?: { isolated?: boolean }) => Promise<void>;
  onDisconnect: (alias: string) => Promise<void>;
  onStopConflict: (alias: string, conflict: OfficialConflict) => Promise<void>;
  onSetHostMode: (alias: string, mode: DataDirMode | "default", connectNow?: boolean) => Promise<void>;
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
  onLsVersionActivated?: (alias: string) => void;
};

export function SettingsView(props: SettingsViewProps) {
  const [activeTab, setActiveTab] = createSignal<SettingsTab>("clients");
  const [mobileConnectedCount, setMobileConnectedCount] = createSignal(0);
  const [settingsSearch, setSettingsSearch] = createSignal("");
  const [filter, setFilter] = createSignal<ClientFilter>("all");
  const [banner, setBanner] = createSignal<{ kind: "info" | "success" | "error"; text: string } | null>(null);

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

  const hostDataDirModeOptions = createMemo(() => [
    {
      value: "default",
      label: zh.hostDataDirModeOptionsLabel3(props.settings.dataDirMode === "shared" ? zh.hostDataDirModeOptions : zh.hostDataDirModeOptions2),
    },
    {
      value: "shared",
      label: zh.hostDataDirModeOptionsLabel,
    },
    {
      value: "isolated",
      label: zh.hostDataDirModeOptionsLabel2,
    },
  ]);

  const selectedLsHost = createMemo(() => props.hosts.find((h) => h.alias === lsHostAlias()));
  const selectedLsStatus = createMemo(() => {
    const alias = lsHostAlias();
    return alias ? lsStatuses[hostKey(alias)] : undefined;
  });

  const mergedReleases = createMemo(() => {
    const status = selectedLsStatus();
    const map = new Map<string, LsReleaseItem>();
    for (const item of status?.verifiedReleases ?? []) {
      map.set(item.version, item);
    }
    for (const item of officialReleases()) {
      if (!map.has(item.version)) {
        map.set(item.version, item);
      }
    }
    const list = Array.from(map.values());
    const verified = list
      .filter((r) => r.verified)
      .sort((a, b) => compareSemverDesc(a.version, b.version));
    const experimental = list
      .filter((r) => !r.verified)
      .sort((a, b) => compareSemverDesc(a.version, b.version));
    return {
      verified,
      experimental,
      maxTestedVersion: verified[0]?.version ?? "",
    };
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

  function showNotice(kind: "info" | "success" | "error", text: string) {
    setBanner({ kind, text });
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
      showNotice(
        "success",
        expCount > 0
          ? zh.fetchOfficialReleases(releases.length, expCount)
          : zh.fetchOfficialReleases2(releases.length),
      );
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

  async function openLsManager(alias: string) {
    setLsHostAlias(alias);
    setCustomPathOpen(false);
    setMoreReleasesOpen(false);
    setShowAllOtherReleases(false);
    setOfficialImportOpen(false);
    requestAnimationFrame(() => {
      if (lsPanelRef && !lsPanelRef.contains(document.activeElement) && isTopmostModal(lsPanelRef)) {
        restoreOverlayFocus(lsPanelRef);
      }
    });
    await loadLsStatus(alias);
  }

  async function loadLsStatus(alias: string) {
    const key = hostKey(alias);
    setLsLoading(key, true);
    setLsError(key, undefined);
    try {
      const status = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_status", { host: alias }),
      );
      setLsStatuses(key, status);
      if (lsHostAlias() === alias) {
        setCustomPathDraft(status.customPath ?? "");
      }
    } catch (err) {
      setLsError(key, String(err));
    } finally {
      setLsLoading(key, false);
    }
  }

  async function installLsRelease(alias: string, release: LsReleaseItem) {
    const key = hostKey(alias);
    setLsError(key, undefined);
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
      showNotice("success", zh.installLsRelease(selectedLsHost()?.label ?? alias, release.version));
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

  async function importOfficialLs(alias: string, candidatePath: string, version?: string | null) {
    const key = hostKey(alias);
    setLsError(key, undefined);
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
      showNotice("success", zh.importOfficialLs);
    } catch (err) {
      setLsError(key, zh.importOfficialLs2(String(err)));
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function activateLsVersion(alias: string, version: string) {
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsActionBusy(key, `activate:${version}`);
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_activate", { host: alias, version }),
      );
      setLsStatuses(key, updated);
      props.onLsVersionActivated?.(alias);
      const isOnline = props.sessions[key]?.phase === "online";
      const displayVer = formatLsVersion(version);
      showNotice(
        "success",
        isOnline
          ? zh.activateLsVersion(displayVer)
          : zh.activateLsVersion2(displayVer),
      );
    } catch (err) {
      setLsError(key, zh.activateLsVersion3(String(err)));
    } finally {
      setLsActionBusy(key, undefined);
    }
  }

  async function uninstallLsVersion(alias: string, version: string) {
    const displayVer = formatLsVersion(version);
    const ok = await askConfirm({
      title: zh.okTitle2,
      message: zh.okMessage2(displayVer),
      confirmLabel: commonText.confirmDelete,
      tone: "danger",
    });
    if (!ok) return;
    const key = hostKey(alias);
    setLsError(key, undefined);
    setLsActionBusy(key, `uninstall:${version}`);
    try {
      const updated = await props.runWithHostKeyRetry(() =>
        invoke<LsStatus>("ls_uninstall", { host: alias, version }),
      );
      setLsStatuses(key, updated);
      showNotice("success", zh.uninstallLsVersion(displayVer));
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
      showNotice("success", pathValue ? zh.saveCustomLsPath : zh.saveCustomLsPath2);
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

  async function saveSettingsPatch(patch: Partial<ExtendedAppSettings>): Promise<boolean> {
    const next: ExtendedAppSettings = { ...props.settings, ...patch };
    setSavingSettings(true);
    setSettingsError("");
    setSettingsSavedHint("");
    try {
      const saved = await invoke<ExtendedAppSettings>("save_app_settings", { settings: next });
      props.onSettingsSaved(saved);
      setSettingsSavedHint(zh.updateSettings);
      setTimeout(() => setSettingsSavedHint(""), 1800);
      return true;
    } catch (err) {
      setSettingsError(zh.updateSettings2(String(err)));
      return false;
    } finally {
      setSavingSettings(false);
    }
  }

  async function updateSettings(patch: Partial<ExtendedAppSettings>): Promise<void> {
    await saveSettingsPatch(patch);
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
      if (cached.activeVersion) return { text: `LS ${formatLsVersion(cached.activeVersion)}`, tone: "ok" };
      if (!cached.supported) return { text: zh.lsSummaryBadgeText2, tone: "warn" };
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
                  <div class={`settings-banner ${item().kind}`}>
                    <span>{item().text}</span>
                    <button type="button" class="icon" aria-label={commonText.dismissNotice} onClick={() => setBanner(null)}>
                      <X size={ICON_SIZE.sm} />
                    </button>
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
                                <span class={`ls-summary-pill tone-${badge().tone}`}>
                                  <HardDrive size={ICON_SIZE.xs} />
                                  {badge().text}
                                </span>
                              </div>
                            </div>
                            <div class="client-phase-badge">
                              <span class={"status-dot " + phase()} />
                              <span>{t.phase[phase()]}</span>
                            </div>
                          </div>

                          <Show when={sess().conflict}>
                            {(conflict) => (
                              <div class="client-inline-note warn">
                                <span>
                                  {conflict().reason}
                                  {conflict().pid ? `（PID ${conflict().pid}）` : ""}
                                </span>
                                <Show when={conflict().commandPreview}>
                                  {(cmd) => (
                                    <code class="client-conflict-cmd" title={cmd()}>
                                      {cmd()}
                                    </code>
                                  )}
                                </Show>
                                <div class="client-conflict-actions">
                                  <button
                                    type="button"
                                    class="primary compact"
                                    disabled={isStoppingConflict()}
                                    onClick={() => void props.onConnect(host.alias)}
                                  >
                                    {zh.primary2}
                                  </button>
                                  <Show when={conflict().canStopProcess && conflict().pid}>
                                    <button
                                      type="button"
                                      class="secondary compact"
                                      disabled={isStoppingConflict()}
                                      onClick={() => void props.onStopConflict(host.alias, conflict())}
                                    >
                                      {isStoppingConflict() ? zh.secondary4 : zh.secondary5(conflict().pid)}
                                    </button>
                                  </Show>
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    disabled={isStoppingConflict()}
                                    onClick={() => void props.onSetHostMode(host.alias, "isolated", true)}
                                  >
                                    {zh.secondary6}
                                  </button>
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    disabled={isStoppingConflict()}
                                    onClick={() => void props.onConnect(host.alias, { isolated: true })}
                                  >
                                    {zh.secondary7}
                                  </button>
                                </div>
                              </div>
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
                              {activeMode() === "shared" ? zh.clientModePill : zh.clientModePill2}
                            </span>
                          </div>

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

                            <div class="client-ssh-manage">
                              <Show when={host.kind === "ssh"}>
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
                              </Show>
                              <button
                                type="button"
                                class="icon"
                                classList={{ active: isLsSelected() }}
                                title={zh.lsSummaryBadgeText4}
                                aria-label={zh.lsSummaryBadgeText4}
                                onClick={() => void openLsManager(host.alias)}
                              >
                                <Wrench size={ICON_SIZE.sm} />
                              </button>
                              <Show when={host.kind === "ssh"}>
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
                              </Show>
                            </div>
                          </div>
                        </article>
                      );
                    }}
                  </For>
                </div>
              </Show>

              {/* Inline Detail LS Version Management Panel */}
              <Show when={selectedLsHost()}>
                {(host) => {
                  const alias = () => host().alias;
                  const key = () => hostKey(alias());
                  const status = () => selectedLsStatus();
                  const loading = () => !!lsLoading[key()];
                  const error = () => lsError[key()];
                  const busy = () => lsActionBusy[key()];
                  const progress = () => installProgress[key()];
                  const installedVersions = createMemo(() => {
                    const st = status();
                    const set = new Set<string>();
                    if (!st) return set;
                    for (const item of st.installed) {
                      set.add(item.version);
                      const matched = resolveImportedMatchedVersion(item, st.officialCandidates);
                      if (matched) set.add(matched);
                    }
                    return set;
                  });
                  const activeInstalledItem = createMemo(() => {
                    const st = status();
                    if (!st) return undefined;
                    return st.installed.find((i) => i.active);
                  });
                  const effectiveActiveVersion = createMemo(() => {
                    const st = status();
                    const active = activeInstalledItem();
                    if (!st || !active) return st?.activeVersion ?? null;
                    return resolveImportedMatchedVersion(active, st.officialCandidates) ?? active.version;
                  });
                  const maxTestedVersion = () => mergedReleases().maxTestedVersion;
                  const recommendedRelease = createMemo(
                    () =>
                      mergedReleases().verified.find((r) => r.recommended) ??
                      mergedReleases().verified[0] ??
                      null,
                  );
                  const unimportedCandidates = createMemo(
                    () => status()?.officialCandidates.filter((c) => !c.alreadyImported) ?? [],
                  );
                  const hasReadyLs = createMemo(() => {
                    const st = status();
                    return Boolean(st && (st.customPath || activeInstalledItem()));
                  });
                  const canUpgradeToMaxTested = createMemo(() => {
                    const st = status();
                    const rec = recommendedRelease();
                    const cur = effectiveActiveVersion();
                    if (!st || !st.supported || st.customPath || !rec || !cur || !/^\d/.test(cur)) {
                      return false;
                    }
                    return compareSemverDesc(cur, rec.version) > 0;
                  });
                  const visibleOtherReleases = createMemo(() => {
                    const all = mergedReleases().experimental;
                    return showAllOtherReleases() ? all : all.slice(0, 5);
                  });

                  return (
                    <Portal>
                    <div class="ls-drawer-backdrop" onClick={() => { if (!browsingLsPath()) setLsHostAlias(""); }} />
                    <div
                      class="ls-detail-panel"
                      ref={lsPanelRef}
                      role="dialog"
                      aria-modal="true"
                      aria-label={`${host().label} 核心版本管理`}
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
                            <HostKindIcon kind={host().kind} size={14} />
                          </div>
                          <div>
                            <div class="ls-panel-title-row">
                              <h3>{host().label} 核心版本管理</h3>
                              <Show when={status()?.platform}>
                                {(plat) => (
                                  <span class="ls-platform-pill">{formatPlatformFriendly(plat())}</span>
                                )}
                              </Show>
                            </div>
                            <span>管理当前设备运行的官方语言服务器，推荐复用本机官方版或安装已实测版本</span>
                          </div>
                        </div>
                        <div class="ls-panel-head-actions">
                          <button
                            type="button"
                            class="secondary compact"
                            disabled={loading() || browsingLsPath()}
                            onClick={() => void loadLsStatus(alias())}
                          >
                            <RefreshCw size={12} classList={{ spin: loading() }} />
                            {zh.secondary12}
                          </button>
                          <button
                            type="button"
                            class="icon"
                            title={commonText.close}
                            aria-label={commonText.close}
                            disabled={browsingLsPath()}
                            onClick={() => { if (!browsingLsPath()) setLsHostAlias(""); }}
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

                      <Show
                        when={status()}
                        fallback={
                          <div class="ls-loading-state">
                            <Show when={loading()} fallback={<span>{zh.span8}</span>}>
                              <span class="spinner" />
                              <span>{zh.span9}{host().label}{zh.span10}</span>
                            </Show>
                          </div>
                        }
                      >
                        {(st) => (
                          <div class="ls-panel-body">
                            {/* Hero Status & Single Recommended CTA */}
                            <Show
                              when={hasReadyLs()}
                              fallback={
                                <Show
                                  when={unimportedCandidates().length > 0}
                                  fallback={
                                    <Show
                                      when={st().supported && recommendedRelease()}
                                      fallback={
                                        <div class="ls-hero-card is-warn">
                                          <div class="ls-hero-main">
                                            <AlertTriangle size={ICON_SIZE.lg} class="ls-hero-icon" />
                                            <div>
                                              <strong>尚未安装可用版本</strong>
                                              <p>
                                                {st().unsupportedReason ||
                                                  "当前平台暂不支持在线下载，请先安装官方 Antigravity 后点右上角刷新导入，或在下方高级选项中指定路径。"}
                                              </p>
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
                                              <strong>推荐安装 v{rec().version}</strong>
                                              <p>
                                                本软件当前最高实测支持 v{maxTestedVersion()}，一键下载并自动启用后即可连接。
                                              </p>
                                            </div>
                                          </div>
                                          <button
                                            type="button"
                                            class="primary compact"
                                            disabled={!!busy()}
                                            onClick={() => void installLsRelease(alias(), rec())}
                                          >
                                            <Download size={ICON_SIZE.sm} />
                                            {busy() === `install:${rec().version}`
                                              ? zh.button4
                                              : `一键下载 v${rec().version}（推荐）`}
                                          </button>
                                        </div>
                                      )}
                                    </Show>
                                  }
                                >
                                  {(() => {
                                    const best = () => unimportedCandidates()[0];
                                    return (
                                      <div class="ls-hero-card is-action">
                                        <div class="ls-hero-main">
                                          <FolderInput size={ICON_SIZE.lg} class="ls-hero-icon" />
                                          <div>
                                            <strong>推荐一键复用官方版本（免下载）</strong>
                                            <p>
                                              检测到已安装 {best().label}
                                              <Show when={best().matchedVersion}>
                                                {(v) => `（${formatLsVersion(v())}）`}
                                              </Show>
                                              ，直接复制即可使用，无需重新从网络下载。
                                            </p>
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
                                            )
                                          }
                                        >
                                          <FolderInput size={ICON_SIZE.sm} />
                                          {busy() === `import:${best().path}`
                                            ? zh.button
                                            : "一键免下载导入（推荐）"}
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
                                    <strong>
                                      已就绪，可直接连接使用
                                    </strong>
                                    <p>
                                      <Show
                                        when={st().customPath}
                                        fallback={
                                          <>
                                            当前正在使用{" "}
                                            <b>
                                              {effectiveActiveVersion()
                                                ? formatLsVersion(effectiveActiveVersion()!)
                                                : zh.strong}
                                            </b>
                                            {activeInstalledItem()?.source === "imported"
                                              ? "（来自官方客户端导入）"
                                              : ""}
                                            ，无需重复下载。
                                            <Show when={maxTestedVersion()}>
                                              {(maxVer) => ` 本软件当前最高实测至 v${maxVer()}。`}
                                            </Show>
                                          </>
                                        }
                                      >
                                        {(custom) => `当前使用自定义路径：${custom()}`}
                                      </Show>
                                    </p>
                                  </div>
                                </div>
                                <Show when={canUpgradeToMaxTested() && recommendedRelease()}>
                                  {(rec) => (
                                    <button
                                      type="button"
                                      class="primary compact"
                                      disabled={!!busy()}
                                      onClick={() => void installLsRelease(alias(), rec())}
                                    >
                                      <Download size={ICON_SIZE.sm} />
                                      {busy() === `install:${rec().version}`
                                        ? zh.button4
                                        : `升级到 v${rec().version}`}
                                    </button>
                                  )}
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

                            {/* Tested Versions (tracks max tested version in this app) */}
                            <div class="ls-subblock">
                              <div class="ls-subblock-head">
                                <div>
                                  <h4>
                                    本软件已实测版本
                                    <Show when={maxTestedVersion()}>
                                      {(maxVer) => `（当前最高实测至 v${maxVer()}）`}
                                    </Show>
                                  </h4>
                                  <span class="ls-subblock-note">
                                    {st().supported
                                      ? "均已经过本软件兼容性实测与完整性校验，推荐优先使用最新版本"
                                      : st().unsupportedReason || "当前平台暂不支持在线下载，请通过官方客户端导入"}
                                  </span>
                                </div>
                              </div>
                              <div class="ls-release-list">
                                <For each={mergedReleases().verified}>
                                  {(rel, idx) => {
                                    const isActiveVer = () => effectiveActiveVersion() === rel.version;
                                    const alreadyInstalled = () => installedVersions().has(rel.version);
                                    const matchingInstalled = () =>
                                      st().installed.find(
                                        (i) =>
                                          i.version === rel.version ||
                                          resolveImportedMatchedVersion(i, st().officialCandidates) === rel.version,
                                      );
                                    const isTopRecommended = () => rel.recommended || idx() === 0;
                                    return (
                                      <div
                                        class="ls-release-row"
                                        classList={{ active: isActiveVer() }}
                                        title={`Build ${rel.executionId}`}
                                      >
                                        <div class="ls-release-info">
                                          <div class="ls-release-title">
                                            <strong>v{rel.version}</strong>
                                            <Show when={isTopRecommended()}>
                                              <span class="pill-recommended">推荐</span>
                                            </Show>
                                            <Show
                                              when={isActiveVer()}
                                              fallback={
                                                <Show when={alreadyInstalled()}>
                                                  <span class="pill-installed">{zh.pillInstalled2}</span>
                                                </Show>
                                              }
                                            >
                                              <span class="active-pill">
                                                <CheckCircle2 size={ICON_SIZE.xs} />
                                                当前使用中
                                              </span>
                                            </Show>
                                          </div>
                                          <span class="ls-release-desc">
                                            {isTopRecommended()
                                              ? "本软件当前最高实测版本，兼容性最佳"
                                              : "历史已实测版本，可供需要时回退"}
                                          </span>
                                        </div>
                                        <div class="ls-version-actions">
                                          <Show
                                            when={!isActiveVer() && matchingInstalled()}
                                            fallback={
                                              <button
                                                type="button"
                                                class="secondary compact"
                                                disabled={!st().supported || !!busy()}
                                                onClick={() => void installLsRelease(alias(), rel)}
                                              >
                                                <Download size={12} />
                                                {busy() === `install:${rel.version}`
                                                  ? zh.button4
                                                  : alreadyInstalled()
                                                    ? zh.button5
                                                    : zh.button6}
                                              </button>
                                            }
                                          >
                                            {(inst) => (
                                              <button
                                                type="button"
                                                class="secondary compact"
                                                disabled={!!busy()}
                                                onClick={() => void activateLsVersion(alias(), inst().version)}
                                              >
                                                {busy() === `activate:${inst().version}`
                                                  ? zh.secondary13
                                                  : "切换到此版本"}
                                              </button>
                                            )}
                                          </Show>
                                        </div>
                                      </div>
                                    );
                                  }}
                                </For>
                              </div>
                            </div>

                            {/* Installed Versions (shown when at least 1 version is installed) */}
                            <Show when={st().installed.length > 0}>
                              <div class="ls-subblock">
                                <div class="ls-subblock-head">
                                  <h4>{zh.h42}</h4>
                                  <span class="count">{st().installed.length}{zh.count}</span>
                                </div>
                                <div class="ls-version-list">
                                  <For each={st().installed}>
                                    {(item) => {
                                      const friendlyVer = () =>
                                        formatInstalledDisplayName(item, st().officialCandidates);
                                      return (
                                        <div class="ls-version-row" classList={{ active: item.active }}>
                                          <div class="ls-version-info">
                                            <div class="ls-version-title">
                                              <strong title={item.version}>{friendlyVer()}</strong>
                                              <span class={`source-pill source-${item.source}`}>
                                                {sourceLabel(item.source)}
                                              </span>
                                              <Show when={item.active}>
                                                <span class="active-pill">
                                                  <CheckCircle2 size={ICON_SIZE.xs} />
                                                  {zh.activePill}
                                                </span>
                                              </Show>
                                              <span class="ls-size-text">{formatBytes(item.sizeBytes)}</span>
                                            </div>
                                            <code class="ls-path-text" title={item.path}>
                                              {item.path}
                                            </code>
                                          </div>
                                          <div class="ls-version-actions">
                                            <Show when={!item.active}>
                                              <button
                                                type="button"
                                                class="secondary compact"
                                                disabled={!!busy()}
                                                onClick={() => void activateLsVersion(alias(), item.version)}
                                              >
                                                {busy() === `activate:${item.version}` ? zh.secondary13 : zh.secondary14}
                                              </button>
                                            </Show>
                                            <button
                                              type="button"
                                              class="secondary compact danger-text"
                                              disabled={item.active || !!busy()}
                                              title={
                                                item.active
                                                  ? zh.secondary15
                                                  : zh.secondary16(friendlyVer())
                                              }
                                              onClick={() => void uninstallLsVersion(alias(), item.version)}
                                            >
                                              <Trash2 size={12} />
                                              {busy() === `uninstall:${item.version}` ? zh.secondary17 : commonText.delete}
                                            </button>
                                          </div>
                                        </div>
                                      );
                                    }}
                                  </For>
                                </div>
                              </div>
                            </Show>

                            {/* Detected Official Installations (expanded only if unimported exists when ready; otherwise collapsible) */}
                            <Show when={st().officialCandidates.length > 0}>
                              <div class="ls-custom-section">
                                <button
                                  type="button"
                                  class="ls-custom-toggle"
                                  aria-expanded={officialImportOpen() || (hasReadyLs() && unimportedCandidates().length > 0)}
                                  onClick={() => setOfficialImportOpen(!officialImportOpen())}
                                >
                                  <Show
                                    when={officialImportOpen() || (hasReadyLs() && unimportedCandidates().length > 0)}
                                    fallback={<ChevronRight size={14} />}
                                  >
                                    <ChevronDown size={14} />
                                  </Show>
                                  <span>从官方客户端导入（免下载）</span>
                                  <span class="pill-installed">
                                    检测到 {st().officialCandidates.length} 个
                                  </span>
                                </button>
                                <Show when={officialImportOpen() || (hasReadyLs() && unimportedCandidates().length > 0)}>
                                  <div class="ls-custom-body">
                                    <p>直接复制本机/远端官方 Antigravity 的语言服务器，免流量、无需网络下载。</p>
                                    <div class="ls-candidate-list">
                                      <For each={st().officialCandidates}>
                                        {(cand) => (
                                          <div class="ls-candidate-row">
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
                                                  <span class="pill-installed">{zh.pillInstalled}</span>
                                                </Show>
                                                <span class="ls-size-text">{formatBytes(cand.sizeBytes)}</span>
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
                                                void importOfficialLs(alias(), cand.path, cand.matchedVersion ?? null)
                                              }
                                            >
                                              <FolderInput size={12} />
                                              {busy() === `import:${cand.path}`
                                                ? zh.button
                                                : cand.alreadyImported
                                                  ? zh.button2
                                                  : zh.button3}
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
                                <Show when={moreReleasesOpen()} fallback={<ChevronRight size={14} />}>
                                  <ChevronDown size={14} />
                                </Show>
                                <span>更多官方版本（尝鲜新版与历史旧版）</span>
                                <Show when={mergedReleases().experimental.length > 0}>
                                  <span class="pill-installed">
                                    {mergedReleases().experimental.length} 个
                                  </span>
                                </Show>
                              </button>
                              <Show when={moreReleasesOpen()}>
                                <div class="ls-custom-body">
                                  <div class="ls-subblock-head ls-more-head">
                                    <span class="ls-subblock-note">
                                      {st().supported
                                        ? `高于 v${maxTestedVersion() || "当前"} 的官方新版尚未经本软件实测，历史旧版仅建议排障回退时使用`
                                        : "当前平台暂不支持在线拉取更多官方版本"}
                                    </span>
                                    <button
                                      type="button"
                                      class="secondary compact"
                                      disabled={!st().supported || fetchingReleases()}
                                      onClick={() => void fetchOfficialReleases()}
                                    >
                                      <RefreshCw size={12} classList={{ spin: fetchingReleases() }} />
                                      拉取官方版本列表
                                    </button>
                                  </div>
                                  <Show
                                    when={mergedReleases().experimental.length > 0}
                                    fallback={
                                      <p class="ls-muted-empty">
                                        {st().supported
                                          ? "点击右上角「拉取官方版本列表」可查看官方最新发布版和历史旧版。"
                                          : st().unsupportedReason || zh.lsMutedEmpty3}
                                      </p>
                                    }
                                  >
                                    <div class="ls-release-list">
                                      <For each={visibleOtherReleases()}>
                                        {(rel) => {
                                          const alreadyInstalled = () => installedVersions().has(rel.version);
                                          const isNewerThanTested = () =>
                                            Boolean(maxTestedVersion()) &&
                                            compareSemverDesc(rel.version, maxTestedVersion()) < 0;
                                          return (
                                            <div class="ls-release-row" title={`Build ${rel.executionId}`}>
                                              <div class="ls-release-info">
                                                <div class="ls-release-title">
                                                  <strong>v{rel.version}</strong>
                                                  <Show
                                                    when={isNewerThanTested()}
                                                    fallback={<span class="pill-installed">历史旧版</span>}
                                                  >
                                                    <span class="pill-experimental">官方新版（尚未实测）</span>
                                                  </Show>
                                                  <Show when={alreadyInstalled()}>
                                                    <span class="pill-installed">{zh.pillInstalled2}</span>
                                                  </Show>
                                                </div>
                                              </div>
                                              <button
                                                type="button"
                                                class="secondary compact"
                                                disabled={!st().supported || !!busy()}
                                                onClick={() => void installLsRelease(alias(), rel)}
                                              >
                                                <Download size={12} />
                                                {busy() === `install:${rel.version}`
                                                  ? zh.button4
                                                  : alreadyInstalled()
                                                    ? zh.button5
                                                    : zh.button6}
                                              </button>
                                            </div>
                                          );
                                        }}
                                      </For>
                                      <Show when={mergedReleases().experimental.length > 5}>
                                        <button
                                          type="button"
                                          class="ls-more-toggle-btn"
                                          onClick={() => setShowAllOtherReleases(!showAllOtherReleases())}
                                        >
                                          {showAllOtherReleases()
                                            ? "收起旧版本列表"
                                            : `展开其余 ${mergedReleases().experimental.length - 5} 个历史版本`}
                                        </button>
                                      </Show>
                                    </div>
                                  </Show>
                                </div>
                              </Show>
                            </div>

                            {/* Collapsible Advanced Custom Path */}
                            <div class="ls-custom-section">
                              <button
                                type="button"
                                class="ls-custom-toggle"
                                aria-expanded={customPathOpen()}
                                disabled={browsingLsPath()}
                                onClick={() => { if (!browsingLsPath()) setCustomPathOpen(!customPathOpen()); }}
                              >
                                <Show when={customPathOpen()} fallback={<ChevronRight size={14} />}>
                                  <ChevronDown size={14} />
                                </Show>
                                <span>{zh.span11}</span>
                                <Show when={st().customPath}>
                                  <span class="pill-installed">{zh.pillInstalled3}</span>
                                </Show>
                              </button>
                              <Show when={customPathOpen()}>
                                <div class="ls-custom-body">
                                  <p>
                                    {zh.p7}<code>language_server</code>{zh.p8}
                                  </p>
                                  <div class="ls-custom-row">
                                    <input
                                      ref={(el) => { customLsInputRef = el; }}
                                      placeholder="/path/to/language_server"
                                      value={customPathDraft()}
                                      onInput={(e) => setCustomPathDraft(e.currentTarget.value)}
                                    />
                                    <Show when={host().kind === "local"}>
                                      <button
                                        ref={(el) => { customLsBrowseBtnRef = el; }}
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
                                </div>
                              </Show>
                            </div>
                          </div>
                        )}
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

              {/* 外观 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Palette size={16} />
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

              {/* 代码字体与终端配置 */}
              <SettingsEditorTerminalCards
                settings={props.settings}
                savingSettings={savingSettings()}
                onUpdateSettings={updateSettings}
              />

              {/* 启动、连接与数据目录 */}
              <div class="settings-card">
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
                      aria-checked={props.settings.dataDirMode === "shared"}
                      class="data-dir-option"
                      classList={{ active: props.settings.dataDirMode === "shared" }}
                      disabled={savingSettings()}
                      onClick={() => void updateSettings({ dataDirMode: "shared" })}
                    >
                      <div class="data-dir-option-head">
                        <strong>{zh.strong15}</strong>
                        <code>antigravity</code>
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
                </div>
              </div>

              {/* 外部编辑器、桌面通知与托盘 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Code2 size={16} />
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

              {/* 上下文与缓存保护 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Flame size={16} />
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

              {/* 已隐藏项目管理 */}
              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <EyeOff size={16} />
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
                              <HostKindIcon kind={group.kind} size={14} />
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
                                <Eye size={12} />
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
                                    <Eye size={12} />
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

              <div class="settings-card">
                <div class="settings-card-head">
                  <div class="settings-card-title">
                    <Download size={16} />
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
                    value={normalizeUpdateChannel(props.settings.updateChannel)}
                    options={UPDATE_CHANNEL_OPTIONS}
                    disabled={savingSettings() || isAppUpdaterInstalling()}
                    onChange={(value) => {
                      const next = normalizeUpdateChannel(value);
                      if (next === normalizeUpdateChannel(props.settings.updateChannel)) return;
                      void (async () => {
                        const ok = await saveSettingsPatch({ updateChannel: next });
                        if (ok) {
                          void recheckUpdatesForChannel(next);
                        }
                      })();
                    }}
                  />
                </div>
                <div class="general-divider" />
                <AppUpdater
                  variant="panel"
                  autoCheck={false}
                  channel={normalizeUpdateChannel(props.settings.updateChannel)}
                />
              </div>
            </section>
          </Show>

          {/* TAB 4: 自定义扩展 */}
          <Show when={activeTab() === "extensions"}>
            <SettingsExtensionsTab
              hosts={props.hosts}
              defaultHost={props.activeHost || props.settings.defaultTarget || "local"}
              searchQuery={settingsSearch()}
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

          {/* TAB 5: 快捷键与数据 */}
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
