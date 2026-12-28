import { commonText, typesText as zh } from "./locales/zh-CN";
import { CURRENT_KEYBINDINGS_VERSION, migrateLegacyCustomKeybindings } from "./lib/hotkeys";
import {
  DEFAULT_EDITOR_TERMINAL_SETTINGS,
  normalizeEditorTerminalSettings,
  type TerminalCursorStyle,
} from "./lib/editorTerminalSettings";
import {
  normalizeReplySuggestionSource,
  type ReplySuggestionSource,
} from "./lib/replySuggestions";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  normalizeNotificationSettings,
  type NotificationEvents,
  type NotificationWhen,
} from "./lib/notifications";
import { sanitizeResponseLanguage } from "./lib/responseLanguage";
import {
  normalizeBrowserEngineMode,
  normalizeBrowserMirrorMode,
  type BrowserInstallProgressLike,
  type BrowserMirrorMode,
  type BrowserRuntimeStatusLike,
} from "./lib/browserRuntimeView";
export { normalizeBrowserEngineMode };
import {
  normalizeHostLsProxies,
  type LsProxyConfig,
  type LsProxyMode,
  type LsProxyRuntimeState,
} from "./lib/lsProxyView";
export type {
  BrowserMirrorMode,
  LsProxyConfig,
  LsProxyMode,
  LsProxyRuntimeState,
  NotificationEvents,
  NotificationWhen,
  ReplySuggestionSource,
  TerminalCursorStyle,
};
export type TargetKind = "local" | "wsl" | "ssh";
export type AuthMethod = "appKey" | "password" | "privateKey";
export type DataDirMode = "shared" | "sharedInsiders" | "isolated";

export const OFFICIAL_DATA_DIR = "antigravity";
export const OFFICIAL_INSIDERS_DATA_DIR = "antigravity-insiders";
export const ISOLATED_DATA_DIR = "antigravity-desktop";

export function isSharedDataDirMode(mode?: DataDirMode | null): boolean {
  return mode === "shared" || mode === "sharedInsiders";
}

export function dataDirNameForMode(mode: DataDirMode): string {
  switch (mode) {
    case "sharedInsiders":
      return OFFICIAL_INSIDERS_DATA_DIR;
    case "isolated":
      return ISOLATED_DATA_DIR;
    case "shared":
    default:
      return OFFICIAL_DATA_DIR;
  }
}

export type Host = {
  alias: string;
  label: string;
  kind: TargetKind;
  hostname: string;
  user: string;
  port: number;
  wslDistro?: string | null;
  authMethod?: AuthMethod | null;
  privateKeyPath?: string | null;
  hasPassword: boolean;
  hasPassphrase: boolean;
};

export type ExternalEditor = "auto" | "cursor" | "vscode" | "zed" | "windsurf";

export type SendShortcut = "enter" | "ctrl_enter";
export type ApprovalPolicy = "ask" | "auto_safe" | "auto_all";
export type UpdateChannel = "stable" | "dev";

export function normalizeUpdateChannel(raw?: string | null): UpdateChannel {
  return raw?.trim().toLowerCase() === "dev" ? "dev" : "stable";
}

export type AppSettings = {
  autoConnect: boolean;
  defaultTarget: string;
  dataDirMode: DataDirMode;
  hostDataDirModes?: Record<string, DataDirMode>;
  hostLsProxies?: Record<string, LsProxyConfig>;
  hiddenProjects?: Record<string, string[]>;
  pinnedProjects?: Record<string, string[]>;
  projectAliases?: Record<string, Record<string, string>>;
  collapsedProjects?: Record<string, string[]>;
  externalEditor?: ExternalEditor | string;
  notificationsEnabled?: boolean;
  notificationEvents?: NotificationEvents;
  notificationWhen?: NotificationWhen | string;
  notificationSound?: string;
  notificationDockBadge?: boolean;
  minimizeToTray?: boolean;
  cacheKeepaliveEnabled?: boolean;
  autoCompactTokens?: number;
  lowQuotaAlertPercent?: number;
  stallHintMinutes?: number;
  themePreset?: string;
  sendShortcut?: SendShortcut | string;
  defaultModel?: string;
  defaultEffort?: string;
  responseLanguage?: string;
  showReplySuggestions?: boolean;
  replySuggestionSource?: ReplySuggestionSource;
  approvalPolicy?: ApprovalPolicy | string;
  pasteCollapseThreshold?: number;
  persistComposerDrafts?: boolean;
  customKeybindings?: Record<string, string>;
  keybindingsVersion?: number;
  codeFontFamily?: string;
  codeFontSize?: number;
  codeLineHeight?: number;
  codeFontLigatures?: boolean;
  terminalFontFamily?: string;
  terminalFontSize?: number;
  terminalLineHeight?: number;
  terminalCursorStyle?: TerminalCursorStyle | string;
  terminalCursorBlink?: boolean;
  terminalScrollback?: number;
  updateChannel?: UpdateChannel | string;
  browserEngineMode?: BrowserEngineMode | string;
  browserCustomExecutablePath?: string;
  browserMirrorMode?: BrowserMirrorMode | string;
  browserCustomMirrorBase?: string;
  browserDownloadProxy?: string;
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
  autoConnect: true,
  defaultTarget: "local",
  dataDirMode: "shared",
  hostDataDirModes: {},
  hostLsProxies: {},
  hiddenProjects: {},
  pinnedProjects: {},
  projectAliases: {},
  collapsedProjects: {},
  externalEditor: "auto",
  ...DEFAULT_NOTIFICATION_SETTINGS,
  notificationEvents: { ...DEFAULT_NOTIFICATION_SETTINGS.notificationEvents },
  minimizeToTray: false,
  cacheKeepaliveEnabled: false,
  autoCompactTokens: 0,
  lowQuotaAlertPercent: 15,
  stallHintMinutes: 5,
  themePreset: "default",
  sendShortcut: "enter",
  defaultModel: "",
  defaultEffort: "",
  responseLanguage: "",
  showReplySuggestions: true,
  replySuggestionSource: "auto",
  approvalPolicy: "ask",
  pasteCollapseThreshold: 600,
  customKeybindings: {},
  keybindingsVersion: CURRENT_KEYBINDINGS_VERSION,
  updateChannel: "stable",
  browserEngineMode: "native",
  browserCustomExecutablePath: "",
  browserMirrorMode: "auto",
  browserCustomMirrorBase: "",
  browserDownloadProxy: "",
  ...DEFAULT_EDITOR_TERMINAL_SETTINGS,
};

export function normalizeAppSettings(raw?: Partial<AppSettings> | null): AppSettings {
  const rawVersion = typeof raw?.keybindingsVersion === "number" ? raw.keybindingsVersion : 0;
  return {
    ...DEFAULT_APP_SETTINGS,
    ...(raw ?? {}),
    ...normalizeNotificationSettings(raw),
    ...normalizeEditorTerminalSettings(raw),
    responseLanguage: sanitizeResponseLanguage(raw?.responseLanguage),
    replySuggestionSource: normalizeReplySuggestionSource(raw?.replySuggestionSource),
    updateChannel: normalizeUpdateChannel(raw?.updateChannel),
    browserEngineMode: normalizeBrowserEngineMode(raw?.browserEngineMode),
    browserCustomExecutablePath: typeof raw?.browserCustomExecutablePath === "string"
      ? raw.browserCustomExecutablePath.trim()
      : "",
    browserMirrorMode: normalizeBrowserMirrorMode(raw?.browserMirrorMode),
    browserCustomMirrorBase: typeof raw?.browserCustomMirrorBase === "string"
      ? raw.browserCustomMirrorBase.trim()
      : "",
    browserDownloadProxy: typeof raw?.browserDownloadProxy === "string"
      ? raw.browserDownloadProxy.trim()
      : "",
    hostDataDirModes: { ...(raw?.hostDataDirModes ?? {}) },
    hostLsProxies: normalizeHostLsProxies(raw?.hostLsProxies),
    hiddenProjects: { ...(raw?.hiddenProjects ?? {}) },
    pinnedProjects: { ...(raw?.pinnedProjects ?? {}) },
    projectAliases: { ...(raw?.projectAliases ?? {}) },
    collapsedProjects: { ...(raw?.collapsedProjects ?? {}) },
    customKeybindings: migrateLegacyCustomKeybindings(raw?.customKeybindings, rawVersion),
    keybindingsVersion: Math.max(rawVersion, CURRENT_KEYBINDINGS_VERSION),
  };
}

export type McpAuthRequirement = "none" | "oauth" | "unspecified";

export type McpProbeResult = {
  ok: boolean;
  resolvedPath: string;
  message: string;
  latencyMs: number;
  authRequirement?: McpAuthRequirement;
};

export type SuggestedUserInputResult = {
  suggestedUserInput: string;
  stepIndex: number;
  supported: boolean;
};

export type StorageStats = {
  logPath: string;
  logBytes: number;
  cacheBytes: number;
  snapshotsBytes: number;
  totalBytes: number;
};

export type CacheClearResult = {
  clearedBytes: number;
  stats: StorageStats;
};

export function effectiveDataDirMode(settings: AppSettings, hostAlias: string): DataDirMode {
  return settings.hostDataDirModes?.[hostAlias] ?? settings.dataDirMode;
}

export function effectiveAppDataDir(settings: AppSettings, hostAlias: string): string {
  return dataDirNameForMode(effectiveDataDirMode(settings, hostAlias));
}

export type OfficialConflict = {
  host: string;
  process: string;
  reason: string;
  appDataDir?: string | null;
  pid?: number | null;
  commandPreview?: string | null;
  canStopProcess?: boolean;
};

export function parseOfficialConflictError(err: unknown): OfficialConflict | null {
  const text = typeof err === "string" ? err : err instanceof Error ? err.message : String(err ?? "");
  const marker = "OFFICIAL_LS_CONFLICT:";
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const raw = text.slice(idx + marker.length).trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Partial<OfficialConflict>;
    if (typeof parsed.host === "string" && typeof parsed.process === "string" && typeof parsed.reason === "string") {
      return {
        host: parsed.host,
        process: parsed.process,
        reason: parsed.reason,
        appDataDir: typeof parsed.appDataDir === "string" ? parsed.appDataDir : null,
        pid: typeof parsed.pid === "number" ? parsed.pid : null,
        commandPreview: typeof parsed.commandPreview === "string" ? parsed.commandPreview : null,
        canStopProcess: parsed.canStopProcess === true,
      };
    }
  } catch {
    // Ignore malformed payload
  }
  return null;
}

export type SwarmSummaryBadge = {
  state: "working" | "standby" | "finished" | string;
  workingCount: number;
  standbyCount: number;
  totalWorkers: number;
  title?: string | null;
};

export type ConversationSummary = {
  cascadeId: string;
  title: string;
  stepCount: number;
  status: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  workspaceUris: string[];
  workspacePaths: string[];
  archived: boolean;
  pinned: boolean;
  swarm?: SwarmSummaryBadge | null;
};

export type ModelQuotaItem = {
  id: string;
  label: string;
  remainingFraction?: number | null;
  resetTime?: string | null;
  disabled: boolean;
};

export type QuotaBucketItem = {
  bucketId: string;
  window: "5h" | "weekly" | string;
  remainingFraction?: number | null;
  resetTime?: string | null;
  isReset: boolean;
};

export type QuotaPoolItem = {
  key: string;
  label: string;
  displayName: string;
  window5h?: QuotaBucketItem | null;
  windowWeekly?: QuotaBucketItem | null;
  modelLabels: string[];
};

export type UserQuotaSummary = {
  accountName?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  planName?: string | null;
  tierName?: string | null;
  tierId?: string | null;
  tierDescription?: string | null;
  promptCreditsRemaining?: number | null;
  promptCreditsMonthly?: number | null;
  flowCreditsRemaining?: number | null;
  flowCreditsMonthly?: number | null;
  models: ModelQuotaItem[];
  quotaPools?: QuotaPoolItem[];
  rawQuotaSummary?: unknown;
};

export type Workspace = {
  id: string;
  name: string;
  primaryPath: string;
  paths: string[];
};

export type Sidebar = {
  hosts: Host[];
  projects: Record<string, string[]>;
  workspaces?: Record<string, Workspace[]>;
  invalidated: string[];
  settings: AppSettings;
  conversations?: Record<string, ConversationSummary[]>;
};

export type SshHostInput = {
  previousAlias?: string | null;
  alias: string;
  hostname: string;
  port: number;
  user: string;
  authMethod: AuthMethod;
  password?: string | null;
  clearPassword?: boolean;
  privateKeyPath?: string | null;
  passphrase?: string | null;
};

export type KnownHostRecord = {
  endpoint: string;
  hostname: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  publicKey: string;
};

export type HostKeyPrompt = {
  hostname: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  publicKey: string;
  previousFingerprint?: string | null;
};

export type ParsedHostKeyError = {
  kind: "unknown" | "changed";
  prompt: HostKeyPrompt;
};

export type SshAuthPromptField = {
  prompt: string;
  echo: boolean;
};

export type SshAuthPromptEvent = {
  requestId: string;
  hostAlias: string;
  hostname: string;
  port: number;
  user: string;
  round: number;
  name: string;
  instructions: string;
  prompts: SshAuthPromptField[];
};

export type SshAuthPromptClosedEvent = {
  requestId: string;
  reason: string;
};

export type LsReleaseItem = {
  version: string;
  executionId: string;
  verified: boolean;
  sha256?: string | null;
  recommended: boolean;
};

export type InstalledLsVersion = {
  version: string;
  path: string;
  sizeBytes: number;
  active: boolean;
  source: "managed" | "imported" | "custom";
};

export type OfficialLsCandidate = {
  path: string;
  label: string;
  matchedVersion?: string | null;
  sizeBytes: number;
  alreadyImported?: boolean;
};

export type LsStatus = {
  host: string;
  platform: string;
  supported: boolean;
  unsupportedReason?: string | null;
  activeVersion?: string | null;
  customPath?: string | null;
  installed: InstalledLsVersion[];
  officialCandidates: OfficialLsCandidate[];
  verifiedReleases: LsReleaseItem[];
};

export type LsInstallProgress = {
  stage: "probing" | "downloading" | "extracting" | "verifying" | "activating" | "done";
  version: string;
  downloadedBytes: number;
  totalBytes?: number | null;
  percent?: number | null;
  message: string;
};

export type Phase = "offline" | "connecting" | "starting" | "signIn" | "authorizing" | "online";

export type HostReadiness = {
  phase: Phase;
  filesReady: boolean;
  languageServerVersion: string;
  languageServerUpdate: string | null;
  dataDirMode?: DataDirMode;
  appDataDir?: string;
  lsProxy?: LsProxyRuntimeState;
  issue: "httpsUnavailable" | "notSignedIn" | "modelCatalog" | "sharedDataConflict" | null;
};

export type HostSessionState = Partial<HostReadiness> & {
  phase: Phase;
  models?: { id: string; label: string }[];
  model?: string;
  error?: string;
  conflict?: OfficialConflict | null;
  runtimeConflict?: OfficialConflict | null;
  upgrading?: boolean;
};

export function hostKindLabel(kind: TargetKind): string {
  switch (kind) {
    case "local":
      return commonText.localHost;
    case "wsl":
      return "WSL";
    case "ssh":
      return "SSH";
  }
}

export function authMethodLabel(method?: AuthMethod | null): string {
  switch (method) {
    case "password":
      return zh.authMethodLabel;
    case "privateKey":
      return zh.authMethodLabel2;
    case "appKey":
    default:
      return zh.authMethodLabel3;
  }
}

export function hostEndpointSummary(host: Host): string {
  if (host.kind === "local") return zh.hostEndpointSummary;
  if (host.kind === "wsl") return host.wslDistro ? `WSL · ${host.wslDistro}` : zh.hostEndpointSummary2;
  const userPart = host.user ? `${host.user}@` : "";
  return `${userPart}${host.hostname}:${host.port}`;
}

export type LiveActivityEvent = {
  stepId: string;
  kind: string;
  label: string;
  detail: string;
  status: string;
};

export type PlanStepItem = {
  title: string;
  status: string;
};

export type TokenGroup = {
  label: string;
  tokens: number;
};

export type StreamTelemetry = {
  ttftMs?: number | null;
  decodeTokPerSec?: number | null;
  contextTokens?: number | null;
  contextLimit?: number | null;
  tokenGroups: TokenGroup[];
  cacheHitRate?: number | null;
  cacheExpiresAt?: number | null;
};

export type ErrorDiagnosis = {
  category: string;
  title: string;
  suggestion: string;
  raw: string;
};

export type SlashCommandItem = {
  name: string;
  description: string;
  source: string;
};

export type ImageAttachment = {
  name: string;
  mimeType: string;
  base64: string;
};

export type BtwMessage = {
  id: string;
  role: string;
  text: string;
  createdAt: string;
};

export type BtwSideThread = {
  id: string;
  parentCascadeId: string;
  sideCascadeId?: string | null;
  title: string;
  collapsed: boolean;
  messages: BtwMessage[];
  createdAt: string;
  updatedAt: string;
};

export type ForkResult = {
  cascadeId: string;
};

export type EditResendResult = {
  cascadeId: string;
  strategy: string;
  revertedToStep?: number | null;
};

export type GitFileEntry = {
  path: string;
  status: string;
  additions: number;
  deletions: number;
};

export type GitStatusSummary = {
  isRepo: boolean;
  branch: string;
  ahead: number;
  behind: number;
  additions: number;
  deletions: number;
  staged: GitFileEntry[];
  unstaged: GitFileEntry[];
  untracked: GitFileEntry[];
};

export type LsMemoryInfo = {
  pid?: number | null;
  rssBytes: number;
  host: string;
  version: string;
  processName: string;
  sampledAtMs: number;
};

export type MobileRelayMode = "auto" | "direct" | "custom";

export type MobileLinkConfig = {
  enabled: boolean;
  relayMode: MobileRelayMode;
  directPort: number;
  customRelays: string[];
  publicAddress: string;
  deviceName: string;
};

export type MobilePairingOfferView = {
  uri: string;
  qrSvg: string;
  expiresAtMs: number;
};

export type PendingPairingView = {
  phoneId: string;
  name: string;
  system: string;
  safetyCode: string[];
  needsApproval: boolean;
};

export type ConnectionPathInfo = {
  kind: "lan" | "direct" | "relay" | string;
  rttMs?: number | null;
  relay?: string | null;
  remoteAddr?: string | null;
};

export type ConnectedPhoneView = {
  id: string;
  name: string;
  system: string;
  away: boolean;
  path?: ConnectionPathInfo | null;
};

export type PairedPhone = {
  id: string;
  key: string;
  name: string;
  system: string;
  fingerprint: string;
  pairedAtMs: number;
  lastSeenMs?: number | null;
  push?: {
    token: string;
    sandbox?: boolean;
  } | null;
};

export type MobileLinkStatus = {
  enabled: boolean;
  transportStatus: "offline" | "starting" | "online" | "degraded" | "error" | string;
  lastError?: string | null;
  deviceId: string;
  deviceName: string;
  fingerprint: string;
  config: MobileLinkConfig;
  relayConnected: boolean;
  relayUrl?: string | null;
  addrs: string[];
  offer?: MobilePairingOfferView | null;
  pendingPairing?: PendingPairingView | null;
  pairedPhones: PairedPhone[];
  connectedPhones: ConnectedPhoneView[];
};

export type RemoteHostConfig = {
  enabled: boolean;
  port: number;
  bindHost: string;
  publicAddress: string;
  hostName: string;
  allowSnapshotHandoff: boolean;
};

export type ActiveRemoteInviteView = {
  code: string;
  uri: string;
  address: string;
  fingerprint: string;
  expiresAtMs: number;
};

export type TrustedRemoteClientDevice = {
  id: string;
  name: string;
  system: string;
  tokenHash: string;
  pairedAtMs: number;
  lastSeenMs?: number | null;
  lastIp?: string | null;
};

export type ConnectedRemoteClientView = {
  id: string;
  name: string;
  system: string;
  remoteIp: string;
  connectedAtMs: number;
};

export type RemoteClientSessionView = {
  connected: boolean;
  profileId: string;
  hostId: string;
  hostName: string;
  address: string;
  fingerprint: string;
  appVersion: string;
  connectedAtMs: number;
};

export type SavedRemoteProfileView = {
  id: string;
  hostId: string;
  name: string;
  address: string;
  fingerprint: string;
  lastConnectedMs: number;
};

export type RemoteStartupMode = "ask" | "last" | "local";

export type RemoteWorkspaceStatus = {
  hostEnabled: boolean;
  hostStatus: "offline" | "listening" | "error" | string;
  hostError?: string | null;
  hostId: string;
  hostName: string;
  listenPort: number;
  fingerprint: string;
  localAddrs: string[];
  hostConfig: RemoteHostConfig;
  activeInvite?: ActiveRemoteInviteView | null;
  trustedClients: TrustedRemoteClientDevice[];
  connectedClients: ConnectedRemoteClientView[];
  clientSession?: RemoteClientSessionView | null;
  savedProfiles: SavedRemoteProfileView[];
  startupMode?: RemoteStartupMode;
  lastTarget?: string | null;
};

export type WorkspaceHandoffSnapshot = {
  activeHost: string;
  activeProject: string;
  activeCascadeId?: string | null;
  openFiles: string[];
  activeFile?: string | null;
  updatedAtMs: number;
};

export type BrowserRuntimeStatus = BrowserRuntimeStatusLike;
export type BrowserInstallProgress = BrowserInstallProgressLike;

export type BrowserEngineMode = "native" | "chrome";

export type BrowserEngineStatus = {
  mode: BrowserEngineMode;
  nativeSupported: boolean;
  nativeEngineLabel: string;
  chromeInstalled: boolean;
};

export type BrowserEngineChangedEvent = {
  mode: BrowserEngineMode;
  status?: BrowserEngineStatus;
};

export type BrowserTabInfo = {
  tabId: string;
  title: string;
  url: string;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  faviconUrl?: string | null;
  active?: boolean;
  aiControlling?: boolean;
  sessionKey?: string;
};

export type BrowserTabListView = {
  tabs: BrowserTabInfo[];
  activeTabId?: string | null;
};

export type BrowserControlMode = "idle" | "ai_controlling" | "human_takeover";

export type BrowserControlState = {
  tabId: string;
  mode: BrowserControlMode;
  ownerLabel?: string | null;
  cascadeId?: string | null;
  sinceMs?: number | null;
};

export type BrowserActionOverlayEvent = {
  tabId: string;
  kind: "click" | "type" | "hover" | "scroll";
  point: { x: number; y: number };
  rect?: { x: number; y: number; width: number; height: number } | null;
  label?: string | null;
  tsMs: number;
};

export type BrowserAiActivityEvent = {
  tool: string;
  tabId?: string;
  sessionKey?: string;
  shouldReveal: boolean;
};

export type BrowserPortForwardResult = {
  remotePort: number;
  localPort: number;
  localUrl: string;
  host?: string | null;
  kind?: "ssh" | "remote_workspace" | "local";
};

export type BrowserPickedElementRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type BrowserPickedElement = {
  selector: string;
  tagName: string;
  id?: string | null;
  classes?: string[];
  text?: string | null;
  htmlSnippet?: string | null;
  rect?: BrowserPickedElementRect | null;
  url?: string | null;
  title?: string | null;
};

export type BrowserDevtoolsStreamEvent =
  | {
      type: "console";
      tabId: string;
      seq: number;
      level: "log" | "info" | "warn" | "error" | "debug";
      text: string;
      stack?: string | null;
      sourceUrl?: string | null;
      lineNumber?: number | null;
      columnNumber?: number | null;
      timestampMs: number;
    }
  | {
      type: "networkRequest";
      tabId: string;
      requestId: string;
      method: string;
      url: string;
      resourceType: string;
      requestHeaders?: Record<string, string>;
      postData?: string | null;
      startedAtMs: number;
    }
  | {
      type: "networkResponse";
      tabId: string;
      requestId: string;
      status: number;
      statusText?: string | null;
      responseHeaders?: Record<string, string>;
      mimeType?: string | null;
      encodedDataLength?: number | null;
      durationMs?: number | null;
    }
  | {
      type: "networkFailed";
      tabId: string;
      requestId: string;
      errorText?: string | null;
      durationMs?: number | null;
    }
  | {
      type: "cursor";
      tabId: string;
      cursor: string;
    }
  | {
      type: "caret";
      tabId: string;
      rect: { x: number; y: number; width: number; height: number } | null;
    }
  | {
      type: "controlState";
      tabId: string;
      state: BrowserControlState;
    }
  | {
      type: "aiOverlay";
      overlay: BrowserActionOverlayEvent;
    }
  | {
      type: "tabUpdated";
      tab: BrowserTabInfo;
    }
  | {
      type: "tabList";
      sessionKey?: string;
      tabs: BrowserTabInfo[];
      activeTabId?: string | null;
    }
  | {
      type: "elementPicked";
      tabId: string;
      element: BrowserPickedElement;
    }
  | {
      type: "pickerState";
      tabId: string;
      active: boolean;
    };

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}
