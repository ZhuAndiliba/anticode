import "./styles/tokens.css";
import "./styles/primitives.css";
import {
  Channel,
  invoke,
  isRemoteWorkspaceConnected,
  localInvoke,
  refreshRemoteWorkspaceSession,
  remoteSession,
  setRemoteHostClients,
  setRemoteWorkspaceSession,
} from "./lib/backend";
import { resolveRemoteStartupAction } from "./lib/remoteStartup";
import {
  formatRunningBackgroundTasksTooltip,
  summarizeSessionBackgroundTasks,
} from "./lib/backgroundTasks";
import {
  resolveDefaultGitSubTab,
  resolveGitWorkbenchBadgeCount,
  shouldAutoCollapseGitPanel,
  type GitSubTab,
} from "./lib/gitWorkbench";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  buildNotificationId,
  createSoundDebouncer,
  dispatchDesktopNotification,
  isMainWindowFocused,
  normalizeNotificationSettings,
  playNotificationSound,
  requestWindowAttention,
  resolveHistorySyncIntervalMs,
  setAppBadgeCount,
  shouldDispatchDesktopNotification,
  updateTrayAttention,
  type DesktopNotificationClickedPayload,
} from "./lib/notifications";
import { initPlatform, macDragRegion } from "./lib/platform";
import { isDroppedImagePath, resolveDroppedPathForHost } from "./lib/droppedFiles";
import { reconcileSnapshotMessages, replaceMessagePatch } from "./lib/chatMerge";
import { canChatInScope, canDispatchToTarget, canStartNewChatOnHost, resolveNewChatProjectPath } from "./lib/chatScope";
import {
  appendReplySuggestion,
  buildNativeSuggestionCacheKey,
  draftContainsSuggestion,
  findReplySuggestionRemovalRanges,
  isStaleNativeSuggestionResponse,
  normalizeReplySuggestionSource,
  parseNativeSuggestedUserInput,
  recordNativeSuggestionSupport,
  resetNativeSuggestionHostState,
  resolveReplySuggestions,
  shouldFetchNativeSuggestion,
} from "./lib/replySuggestions";
import {
  appendDraftParts,
  composerDraftFromMessageEdit,
  hasComposerDraftContent,
  orderedDraftText,
  type DraftPart,
  type OrderedDraft,
  removeDraftRanges,
  removeFailedComposerDraft,
  snapshotComposerDraft,
  takeFailedComposerDraft,
  updateDraftText,
  updateQueuedDraft,
  withComposerDraftRecovery,
  type ComposerDraft,
  type FailedComposerDraft,
} from "./lib/composerDraft";
import { isCompositionKey } from "./lib/composerKeyboard";
import { restoreOverlayFocus, trapOverlayTab } from "./lib/overlayFocus";
import { allowExitAfterDraftSave, createDraftRestoreGate, createDraftSaveReporter, captureDraftRemoval, draftArchive, draftContents, findRestoredTemporaryCascadeId, unpackDraftArchive, type DraftMutation, type DraftSnapshot } from "./lib/draftStorage";
import { findConversationBodyHit, type ConversationBodyHit } from "./lib/conversationSearch";
import {
  clearHostConversationApprovalOverrides,
  collectGlobalApprovalSyncTargets,
  conversationApprovalKey,
  copyConversationApprovalOverride,
  createConversationApprovalSyncQueue,
  deleteConversationApprovalOverrides,
  evaluateConversationApprovals,
  hasNewManualApproval,
  isPersistedApprovalCascadeId,
  loadConversationApprovalOverrides,
  migrateConversationApprovalOverride,
  normalizeApprovalPolicy,
  parseConversationApprovalKey,
  resolveConversationApprovalPolicy,
  saveConversationApprovalOverrides,
  setConversationApprovalOverride,
  type ApprovalPolicy,
  type ChatApprovalCacheEntry,
  type ConversationApprovalOverride,
  type ConversationApprovalOverrides,
  type HistoryApprovalEntry,
} from "./lib/conversationApproval";
import { captureVirtualReadingAnchor, createTemporaryCascadeId, isTemporaryCascadeId, messageReadingIds, migrateConversationNavigation, NEW_CHAT_KEY, persistedCascadeId, pruneConversationNavigation, readingScrollIntent, readingScrollPlan, readingTailStamp, sameConversation, shouldUnanchorOnUserInput, stableVirtualMessageKeys, virtualReadingOffsetOf, visitConversation, type ConversationLocation, type ReadingFolds, type ReadingPosition, type ReadingViewport } from "./lib/readingPosition";
import {
  buildMinimapModelEntries,
  computeScrollToIndexTop,
  computeVirtualRange,
  createVirtualFeedState,
  estimateMessageHeight,
  findActiveMinimapIndex,
  type MinimapModelEntry,
  type ScrollToIndexAlign,
  type VirtualItemOffset,
} from "./lib/virtualFeed";
import { createHeightMotionController, type HeightMotionElementLike } from "./lib/heightMotion";
import { attachLongSelection, extractMessagePlainText, type ElementLike, type LongSelectionController } from "./lib/longSelection";
import { createFileCandidateService, type FileCandidate } from "./lib/fileCandidates";
import {
  AlertTriangle,
  ArrowRight,
  ArrowLeft,
  ArrowDown,
  ArrowUpRight,
  Bug,
  Check,
  ChevronRight,
  CircleHelp,
  Code2,
  Compass,
  Copy,
  CornerDownRight,
  ExternalLink,
  Eye,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCompareArrows,
  GitFork,
  Globe,
  Layers,
  LayoutGrid,
  ListChecks,
  MessageSquare,
  PanelLeft,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Quote,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Terminal,
  Unplug,
  Wrench,
  X,
  ChevronLeft,
} from "lucide-solid";
import { For, Show, batch, createEffect, createMemo, createSelector, createSignal, createUniqueId, lazy, on, onCleanup, onMount, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import { AccountAuthModal } from "./components/AccountAuthModal";
import { HostAvatarBadge } from "./components/HostAvatarBadge";
import { ApprovalCard, approvalKey, type PendingApproval } from "./components/ApprovalCard";
import { AppUpdater } from "./components/AppUpdater";
import {
  ArtifactPreviewPane,
  ArtifactViewerModal,
  isBrainArtifactPath,
  isHtmlFilePath,
  isImageFilePath,
} from "./components/ArtifactViewerModal";
import { LocalLsSetupCard } from "./components/LocalLsSetupCard";
import { OfficialConflictGuide } from "./components/OfficialConflictGuide";
import { isLocalLsMissingError, needsLocalLsSetup } from "./lib/lsVersionView";
import {
  collectArtifactPathsFromText,
  normalizePreviewPath,
  upsertPreviewEntry,
  type PreviewEntry,
} from "./lib/previewHistory";
import {
  AssistantTimeline,
  type AssistantTimelineTurnLabels,
  type HistorySegment,
  type SubagentOpenInfo,
} from "./components/AssistantTimeline";
import { SubagentLayer, SubagentUnderlay, type SubagentDescriptor } from "./components/SubagentLayer";
import { Button, ICON_SIZE } from "./components/ui";
import { formatTurnDuration, hasConcreteLiveActivity } from "./lib/turnFolds";
import { BtwSideChat, type BtwSideThread as UiBtwSideThread, type BtwTurn } from "./components/BtwSideChat";
import {
  ChatComposer,
  type ChatComposerProps,
  type ComposerCacheStatus,
  type ComposerContextStatus,
  type ComposerGitStatus,
  type ComposerImageAttachment,
  type ComposerLsMemoryStatus,
  type ComposerQuotaBreakdownItem,
  type ComposerQuotaSummary,
  type ComposerQuoteAttachment,
  type ComposerSendPayload,
  type ComposerStallHint,
  type MentionConversationItem,
  type PastedTextCapsule,
  type QueuedMessage,
  type ReasoningEffort,
} from "./components/ChatComposer";
import { ChatFindBar, clearChatFindHighlights, focusChatFindMatch, highlightChatMatches } from "./components/ChatFindBar";
import { ChatMinimap, type MinimapItem } from "./components/ChatMinimap";
import { ConfirmDialogHost, askConfirm, askConfirmChoice } from "./components/ConfirmDialog";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuEntry } from "./components/ContextMenu";
import { type FileDiffItem } from "./components/DiffReview";
import { type GitFileDiff } from "./components/GitPanel";
import {
  GlobalSearchModal,
  type GlobalSearchResultItem,
  type GlobalSearchResponse,
  type SearchableConversationItem,
} from "./components/GlobalSearchModal";
import { GoalAndStepsBar, type GoalState } from "./components/GoalAndStepsBar";
import { HostKeyModal, parseHostKeyError } from "./components/HostKeyModal";
import { LightboxModal, type LightboxItem } from "./components/LightboxModal";
import { LiveActivityFeed } from "./components/LiveActivityFeed";
import {
  extractNextButtons,
  MarkdownMessage,
  type FileLinkInfo,
  type MessageImage,
} from "./components/MarkdownMessage";
import { PriorityBell, type PriorityNotificationItem } from "./components/PriorityBell";
import { SelectionQuoteBar } from "./components/SelectionQuoteBar";
import {
  formatShortcutDisplay,
  matchesShortcutCombo,
  SHORTCUT_DEFINITIONS,
} from "./components/SettingsShortcutsDataTab";
import {
  CURRENT_KEYBINDINGS_VERSION,
  detectHostPlatform,
  shouldBypassGlobalShortcut,
  shouldCloseTabOnShortcut,
} from "./lib/hotkeys";
import {
  ProjectSidebarTree,
  type ConversationStatusBadge,
  type SidebarProjectItem,
} from "./components/ProjectSidebarTree";
import { QuickOpenModal } from "./components/QuickOpenModal";
import { ResizeHandle } from "./components/ResizeHandle";
import {
  BackgroundTasksPill,
} from "./components/BackgroundTasksPopover";
import {
  EnvironmentPickerModal,
  EnvironmentSwitcherPill,
} from "./components/EnvironmentSwitcher";
import {
  HostKindIcon,
  SettingsView,
  type SettingsExtensionsFocus,
  type SettingsTab,
} from "./components/SettingsView";
import { SshAuthModal } from "./components/SshAuthModal";
import { SshHostModal } from "./components/SshHostModal";
import { WorkspaceModal, type WorkspaceModalMode } from "./components/WorkspaceModal";
import { ThemeToggle } from "./components/ThemeToggle";
import { MessageCopyButton, ThinkingDots } from "./components/ThinkingDots";
import {
  type OverviewEventFilter,
  type OverviewModelsMode,
  type OverviewSubTab,
} from "./components/UsageOverview";
import { type ErrorDiagnosis as UiErrorDiagnosis } from "./components/UsageOverview";
import { createQueueDispatcher } from "./lib/queueDispatch";
import {
  computeConversationCacheObservation,
  defaultModelCacheWindowMs,
  type UsageDashboardData,
} from "./lib/usageOverview";
import { sharedQuotaTracker } from "./lib/quotaTracker";
import { locale, t as reviewText, ui } from "./i18n";
import {
  assistantTimelineText,
  backgroundTasksText,
  browserPanelText,
  commonText,
  closeGuard,
  diffReviewText,
  editorText,
  environmentSwitcherText,
  gitWorkbenchText,
  lightboxText,
  mermaidBlockText,
  messages as t,
  projectSidebarTreeText,
  serverUpdate,
  sshAuthModalText,
  subagentLayerText,
} from "./locales/zh-CN";
import {
  SSH_AUTH_PROMPT_CLOSED_EVENT,
  SSH_AUTH_PROMPT_EVENT,
  createEmptySshAuthQueue,
  dismissSshAuthPromptById,
  enqueueSshAuthPrompt,
  isSshAuthCancelledError,
  parseSshAuthPromptClosedEvent,
  parseSshAuthPromptEvent,
} from "./lib/sshAuth";
import { extractCitationDisplayPath, parseFileLocation, splitFilePath, toProjectRelativePath } from "./lib/paths";
import {
  deleteWorkspace as deleteWorkspaceApi,
  listHostWorkspaces,
  renameWorkspace as renameWorkspaceApi,
  setWorkspacePrimaryDir as setWorkspacePrimaryDirApi,
} from "./lib/workspaceApi";
import {
  collectUncoveredConversationPathSignature,
  formatWorkspaceDisplayPath,
  groupConversationsByWorkspace,
  matchConversationWorkspace,
  normalizeWorkspacePathKey,
  resolveWorkspaceTargetPath,
  workspacesFromLegacyProjects,
} from "./lib/workspaces";
import type { OpenFileRequest, ProjectCodeSelection } from "./project-files";
import { pluginEventBus } from "./plugins/events";
import { pluginHost, setPluginNoticeHandler, setPluginViewOpenHandler } from "./plugins/host";
import { PluginViewHost, SlotHost } from "./plugins/SlotHost";
import { applyHostThemeTokens, initTheme } from "./theme";
import {
  buildCodeCssTokens,
  DEFAULT_CODE_FONT_SETTINGS,
  DEFAULT_EDITOR_TERMINAL_SETTINGS,
  normalizeCodeFontSettings,
  normalizeEditorTerminalSettings,
  type CodeFontSettings,
  type EditorTerminalSettings,
} from "./lib/editorTerminalSettings";
import {
  DEFAULT_APP_SETTINGS,
  dataDirNameForMode,
  formatBytes,
  hostEndpointSummary,
  hostKindLabel,
  isSharedDataDirMode,
  normalizeAppSettings,
  parseOfficialConflictError,
  type AppSettings,
  type BtwMessage,
  type BtwSideThread,
  type ConversationSummary,
  type DataDirMode,
  type LsProxyConfig,
  type EditResendResult,
  type ErrorDiagnosis,
  type ForkResult,
  type GitStatusSummary,
  type Host,
  type HostReadiness,
  type HostSessionState,
  type ImageAttachment,
  type LiveActivityEvent,
  type LsMemoryInfo,
  type LsStatus,
  type ModelQuotaItem,
  type OfficialConflict,
  type ParsedHostKeyError,
  type Phase,
  type PlanStepItem,
  type QuotaBucketItem,
  type QuotaPoolItem,
  type RemoteStartupMode,
  type RemoteWorkspaceStatus,
  type SavedRemoteProfileView,
  type Sidebar,
  type SlashCommandItem,
  type StreamTelemetry,
  type SuggestedUserInputResult,
  type TargetKind,
  type UserQuotaSummary,
  type Workspace,
} from "./types";

import {
  DEFAULT_BROWSER_INSPECTOR_WIDTH,
  MAX_BROWSER_INSPECTOR_WIDTH,
  resolveInspectorWidthBounds,
} from "./lib/browserLayout";
import {
  normalizeBrowserSessionKey,
  type BrowserDebugCitation,
} from "./lib/browserDevtools";
import {
  recordUserDismissedBrowserPanel,
  resolveBrowserAutoReveal,
} from "./lib/browserAutoReveal";
import {
  normalizeBrowserEngineMode,
  type BrowserAiActivityEvent,
  type BrowserTabListView,
} from "./types";
import {
  extractLocalServerUrls,
  mergeDetectedLocalServers,
  type DetectedLocalServer,
} from "./lib/browserLocalPorts";
import { normalizeBrowserMirrorMode } from "./lib/browserRuntimeView";
import type {
  BrowserOpenUrlRequest,
  BrowserWorkbenchBadgeState,
} from "./components/BrowserPanel";
// Heavy panels are split out of the startup bundle and loaded on first use.
const BrowserPanel = lazy(() => import("./components/BrowserPanel").then((m) => ({ default: m.BrowserPanel })));
const DiffReview = lazy(() => import("./components/DiffReview").then((m) => ({ default: m.DiffReview })));
const GitPanel = lazy(() => import("./components/GitPanel").then((m) => ({ default: m.GitPanel })));
const TerminalPanel = lazy(() => import("./components/TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
const UsageOverview = lazy(() => import("./components/UsageOverview").then((m) => ({ default: m.UsageOverview })));
const ProjectFiles = lazy(() => import("./project-files"));
const SwarmBoard = lazy(() => import("./SwarmBoard").then((m) => ({ default: m.SwarmBoard })));
import "./style.css";
import { mainViewText as zh } from "./locales/zh-CN";
import { copyText } from "./lib/clipboard";
import { hostKey } from "./lib/hostKey";
import { basename } from "./lib/paths";

type Model = { id: string; label: string };
type HistoryActivityItem = { kind: string; text: string };
type Message = {
  role: "you" | "assistant" | "error";
  text: string;
  images?: MessageImage[];
  preserveImages?: boolean;
  cancelled?: boolean;
  activities?: HistoryActivityItem[];
  toolCount?: number;
  segments?: HistorySegment[];
  stepIndex?: number;
};
type Chat = {
  cascadeId?: string;
  messages: Message[];
  loading?: boolean;
  pending?: boolean;
  stopping?: boolean;
  error?: string;
  approvals?: PendingApproval[];
  diffs?: FileDiffItem[];
  liveActivities?: LiveActivityEvent[];
  planSteps?: PlanStepItem[];
  telemetry?: StreamTelemetry | null;
  speedHistory?: number[];
  lastErrorDiagnosis?: UiErrorDiagnosis | null;
  lastActivityAt?: number;
  turnStartedAtMs?: number;
  lastTurnDurationMs?: number;
};

type LoadedConversationResponse = {
  cascadeId: string;
  status: string;
  stepCount: number;
  messages: Message[];
  workspacePaths?: string[];
};

type SwarmTranscriptEntry = {
  role: "user" | "agent" | "error";
  text: string;
};

type ActiveSubagentView = SubagentDescriptor & {
  host: string;
  project: string;
  parentCascadeId: string;
  cascadeId?: string | null;
  swarmMember?: string | null;
  fallbackDetail?: string | null;
  loading: boolean;
  error: string | null;
  messages: Message[];
  transcriptEntries: SwarmTranscriptEntry[];
};

const ASSISTANT_TURN_LABELS: AssistantTimelineTurnLabels = {
  runningElapsed: assistantTimelineText.runningElapsed,
  completedSummary: assistantTimelineText.completedSummary,
  completedStepsOnly: assistantTimelineText.completedStepsOnly,
  editedFilesCount: assistantTimelineText.editedFilesCount,
  liveWaiting: assistantTimelineText.liveWaiting,
  expandDetails: assistantTimelineText.expandDetails,
  collapseDetails: assistantTimelineText.collapseDetails,
};

const CASCADE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION_URI_RE = /conversation:\/\/([a-zA-Z0-9_-]{8,})/i;

function isLikelyCascadeId(raw?: string | null): boolean {
  const s = (raw ?? "").trim();
  if (!s || /\s/.test(s)) return false;
  if (CASCADE_UUID_RE.test(s)) return true;
  return s.length >= 20 && /^[a-zA-Z0-9_-]+$/.test(s) && /\d/.test(s);
}

function extractConversationIdFromDetail(detail?: string | null): string | null {
  if (!detail) return null;
  const m = CONVERSATION_URI_RE.exec(detail);
  return m?.[1]?.trim() || null;
}

function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

function resolveTurnTiming(
  prevChat: Chat | undefined,
  effectiveRunning: boolean,
  now: number,
): { turnStartedAtMs?: number; lastTurnDurationMs?: number } {
  const wasPending = Boolean(prevChat?.pending);
  if (effectiveRunning) {
    return {
      turnStartedAtMs: prevChat?.turnStartedAtMs ?? now,
      lastTurnDurationMs: prevChat?.lastTurnDurationMs,
    };
  }
  if (wasPending && prevChat?.turnStartedAtMs) {
    return {
      turnStartedAtMs: undefined,
      lastTurnDurationMs: Math.max(0, now - prevChat.turnStartedAtMs),
    };
  }
  return {
    turnStartedAtMs: undefined,
    lastTurnDurationMs: prevChat?.lastTurnDurationMs,
  };
}
type ChatEvent =
  | { type: "started"; cascadeId: string }
  | { type: "reply"; text: string }
  | { type: "approvals"; items: PendingApproval[] }
  | { type: "diffs"; items: FileDiffItem[] }
  | { type: "activity"; items: LiveActivityEvent[] }
  | { type: "planSteps"; steps: PlanStepItem[] }
  | { type: "telemetry"; telemetry: StreamTelemetry }
  | { type: "cancelled" };

type ConversationStreamEvent =
  | {
      type: "snapshot";
      cascadeId: string;
      running: boolean;
      messages: Message[];
      liveActivities: LiveActivityEvent[];
      planSteps: PlanStepItem[];
      approvals: PendingApproval[];
      diffs: FileDiffItem[];
      telemetry: StreamTelemetry | null;
      error: string | null;
      workspacePaths: string[];
    }
  | {
      type: "turnDelta";
      cascadeId: string;
      running: boolean;
      baseIndex: number;
      tailMessages: Message[];
      liveActivities: LiveActivityEvent[];
      planSteps: PlanStepItem[];
      approvals: PendingApproval[];
      diffs?: FileDiffItem[] | null;
      telemetry: StreamTelemetry | null;
      error: string | null;
    }
  | {
      type: "diffs";
      cascadeId: string;
      diffs: FileDiffItem[];
    }
  | {
      type: "reconnecting";
      cascadeId: string;
      reason: string;
    };

type WorkbenchTab = "Preview" | "Browser" | "Files" | "Git" | "Terminal" | "Usage" | "Swarm";

type HostKeyQueueItem = {
  parsed: ParsedHostKeyError;
  resolve: (trusted: boolean) => void;
};

type ManagedBtwThread = UiBtwSideThread & {
  parentCascadeId: string;
  sideCascadeId?: string | null;
  collapsed?: boolean;
  createdAtIso: string;
  updatedAtIso: string;
};

type UnreadEntry = {
  host: string;
  projectPath: string;
  cascadeId: string;
  title: string;
  summary?: string;
  updatedAt: string;
};

type ToastAction = { label: string; run: () => void };

type ToastMessage = {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
  action?: ToastAction;
};

const STORAGE_WORKSPACE_MODE = "ag-workspace-mode";
const STORAGE_RAIL_WIDTH = "ag-rail-width";
const STORAGE_INSPECTOR_WIDTH = "ag-inspector-width";
const STORAGE_BROWSER_INSPECTOR_WIDTH = "ag-browser-inspector-width";
const STORAGE_IDE_CHAT_WIDTH = "ag-ide-chat-width";
const STORAGE_GOAL_PREFIX = "ag.goal.v1:";
const DEFAULT_RAIL_WIDTH = 252;
const DEFAULT_INSPECTOR_WIDTH = 470;
const DEFAULT_IDE_CHAT_WIDTH = 480;
const SHORT_QUOTA_WINDOW_HOURS = 24;

const WORKBENCH_TABS: readonly {
  name: WorkbenchTab;
  label: string;
  icon: typeof Folder;
}[] = [
  { name: "Preview", label: zh.workbenchTabsLabelPreview, icon: Eye },
  { name: "Browser", label: zh.workbenchTabsLabelBrowser, icon: Globe },
  { name: "Files", label: zh.workbenchTabsLabel, icon: Folder },
  { name: "Git", label: "Git", icon: GitBranch },
  { name: "Terminal", label: zh.workbenchTabsLabel4, icon: Terminal },
  { name: "Usage", label: zh.workbenchTabsLabel5, icon: Sparkles },
  { name: "Swarm", label: "Swarm", icon: LayoutGrid },
];

const VALID_WORKBENCH_TABS = new Set<WorkbenchTab>(WORKBENCH_TABS.map((item) => item.name));

function normalizeWorkbenchTab(raw: unknown, mode: "agent" | "ide" = readStoredMode()): WorkbenchTab {
  if (typeof raw === "string") {
    if (VALID_WORKBENCH_TABS.has(raw as WorkbenchTab)) return raw as WorkbenchTab;
    if (raw === "Search") return "Files";
    if (raw === "Changes") return "Git";
  }
  return mode === "ide" ? "Files" : "Git";
}

function hasRunningThinkingOrFocus(items?: readonly LiveActivityEvent[] | null): boolean {
  if (!items || items.length === 0) return false;
  return items.some((item) => {
    const kind = item.kind.trim().toLowerCase();
    if (kind === "focus") return Boolean(item.label.trim());
    if (kind === "thinking" || kind === "reasoning" || kind === "thought") {
      const status = item.status.trim().toLowerCase();
      return status === "running" || status === "in_progress" || status === "pending" || status === "active";
    }
    return false;
  });
}

const clampNumber = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)));

function readStoredMode(): "agent" | "ide" {
  try {
    return localStorage.getItem(STORAGE_WORKSPACE_MODE) === "ide" ? "ide" : "agent";
  } catch {
    return "agent";
  }
}

function readStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    return Number.isFinite(raw) && raw > 0 ? clampNumber(raw, min, max) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota / privacy errors
  }
}

function goalStorageKey(host: string, project: string, cascadeId: string): string {
  return cascadeId
    ? `${STORAGE_GOAL_PREFIX}cascade:${host}::${cascadeId}`
    : `${STORAGE_GOAL_PREFIX}draft:${host}::${normalizePath(project)}`;
}

function readStoredGoal(storageKey: string): GoalState | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GoalState>;
    if (typeof parsed.text === "string" && parsed.text.trim()) {
      return {
        text: parsed.text.trim(),
        completed: Boolean(parsed.completed),
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      };
    }
  } catch {
    // Ignore malformed localStorage entries
  }
  return null;
}

function writeStoredGoal(storageKey: string, goal: GoalState | null) {
  try {
    if (!goal || !goal.text.trim()) {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(storageKey, JSON.stringify(goal));
    }
  } catch {
    // Ignore storage quota / privacy errors
  }
}

function isDialogBackdropClick(event: MouseEvent & { currentTarget: HTMLDialogElement }): boolean {
  if (event.target !== event.currentTarget) return false;
  const rect = event.currentTarget.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

function StarterPromptIcon(props: { kind: "compass" | "code" | "bug" | "list" }) {
  switch (props.kind) {
    case "compass":
      return <Compass size={15} />;
    case "code":
      return <Code2 size={15} />;
    case "bug":
      return <Bug size={15} />;
    case "list":
      return <ListChecks size={15} />;
  }
}

const normalizePath = (path: string) => {
  const trimmed = path.trim();
  if (!trimmed) return "";
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const slash = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
    const drive = slash[0].toLowerCase();
    const rest = slash.slice(2).replace(/\/+$/, "");
    return rest ? `${drive}:${rest.toLowerCase()}` : `${drive}:/`;
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    const rest = trimmed.replace(/^[\\/]+/, "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
    return rest ? `//${rest.toLowerCase()}` : "//";
  }
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+/g, "/").replace(/\/+$/, "");
};

function resolveFullPath(project: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return project;
  if (
    trimmed.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//")
  ) {
    return trimmed;
  }
  const cleanRel = trimmed.replace(/^\.[\\/]/, "");
  if (!project) return cleanRel;
  const usesBackslash = project.includes("\\") && !project.includes("/");
  const sep = usesBackslash ? "\\" : "/";
  const base = project.replace(/[\\/]+$/, "");
  const rel = usesBackslash ? cleanRel.replace(/\//g, "\\") : cleanRel.replace(/\\/g, "/");
  return `${base}${sep}${rel}`;
}

function makeUid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const makeChatKey = (host: string, path: string, cascadeId: string) =>
  JSON.stringify([host, path, cascadeId || NEW_CHAT_KEY]);

function parseChatKey(key: string): [host: string, path: string, cascadeId: string] | null {
  if (!key) return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string"
    ) {
      return [parsed[0], parsed[1], parsed[2]];
    }
  } catch {
    // Ignore malformed key
  }
  return null;
}

const makeProjectScopeKey = (host: string, project: string) => JSON.stringify([host, normalizePath(project)]);

const makeUnreadKey = (host: string, cascadeId: string) => `${host}::${cascadeId}`;

function formatQuotaResetShort(raw?: string | null): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  const diffSec = Math.round((ms - Date.now()) / 1000);
  if (diffSec <= 0) return zh.formatQuotaResetShort;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return zh.formatQuotaResetShort2(mins);
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? zh.formatQuotaResetShort3(hours, remMins) : zh.formatQuotaResetShort4(hours);
  const days = Math.floor(hours / 24);
  return zh.formatQuotaResetShort5(days);
}

function resolveQuotaBucket(
  bucket?: QuotaBucketItem | null,
): { pct: number; resetLabel: string | null } | null {
  if (!bucket) return null;
  const nowMs = Date.now();
  const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : Number.NaN;
  const isLiveReset =
    bucket.isReset ||
    (Number.isFinite(resetMs) &&
      nowMs >= resetMs &&
      (bucket.remainingFraction == null || bucket.remainingFraction < 1));
  if (isLiveReset) {
    return {
      pct: 100,
      resetLabel: zh.resolveQuotaBucketResetLabel,
    };
  }
  if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) {
    return null;
  }
  return {
    pct: Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100))),
    resetLabel: formatQuotaResetShort(bucket.resetTime),
  };
}

function pickQuotaPoolForModel(
  pools: readonly QuotaPoolItem[],
  selectedModelHint?: string | null,
): QuotaPoolItem | null {
  if (pools.length === 0) return null;
  const text = (selectedModelHint ?? "").trim().toLowerCase();
  const findByKey = (key: string) => pools.find((p) => p.key.toLowerCase() === key) ?? null;

  if (text) {
    if (text.includes("carbon")) {
      const carbonPool = findByKey("carbon");
      if (carbonPool) return carbonPool;
    }
    if (text.includes("argon")) {
      const argonPool = findByKey("argon");
      if (argonPool) return argonPool;
    }
    if (/(?:claude|opus|sonnet|haiku|gpt|openai)/i.test(text)) {
      const claudePool = findByKey("claude");
      if (claudePool) return claudePool;
    }
  }

  return findByKey("gemini") ?? pools[0] ?? null;
}

function buildComposerQuotaSummary(
  data?: UserQuotaSummary | null,
  selectedModelHint?: string | null,
): ComposerQuotaSummary | null {
  if (!data) return null;

  const pools = data.quotaPools ?? [];
  if (pools.length > 0) {
    const activePool = pickQuotaPoolForModel(pools, selectedModelHint);
    const fiveHour = resolveQuotaBucket(activePool?.window5h);
    const weekly = resolveQuotaBucket(activePool?.windowWeekly);

    const breakdown: ComposerQuotaBreakdownItem[] = [];
    for (const pool of pools) {
      const poolName = pool.label || pool.displayName || pool.key;
      const b5 = resolveQuotaBucket(pool.window5h);
      const bw = resolveQuotaBucket(pool.windowWeekly);
      if (b5 && bw) {
        breakdown.push({
          label: `${poolName} (5h)`,
          remainingPct: b5.pct,
          resetLabel: b5.resetLabel,
        });
        breakdown.push({
          label: zh.buildComposerQuotaSummaryLabel(poolName),
          remainingPct: bw.pct,
          resetLabel: bw.resetLabel,
        });
      } else if (b5) {
        breakdown.push({
          label: poolName,
          remainingPct: b5.pct,
          resetLabel: b5.resetLabel,
        });
      } else if (bw) {
        breakdown.push({
          label: zh.buildComposerQuotaSummaryLabel(poolName),
          remainingPct: bw.pct,
          resetLabel: bw.resetLabel,
        });
      }
    }

    if (!fiveHour && !weekly && breakdown.length === 0) return null;
    return {
      fiveHourRemainingPct: fiveHour?.pct,
      fiveHourResetLabel: fiveHour?.resetLabel ?? undefined,
      weeklyRemainingPct: weekly?.pct,
      weeklyResetLabel: weekly?.resetLabel ?? undefined,
      modelBreakdown: breakdown,
    };
  }

  // Fallback for legacy responses without quotaPools (5h window only; never synthesize weekly from prompt/flow credits)
  const models = (data.models ?? []).filter((m) => !m.disabled && m.remainingFraction != null);
  const shortModels: ModelQuotaItem[] = [];

  for (const m of models) {
    const ms = m.resetTime ? Date.parse(m.resetTime) : Number.NaN;
    if (Number.isFinite(ms)) {
      const hours = (ms - Date.now()) / 3_600_000;
      if (hours <= SHORT_QUOTA_WINDOW_HOURS) shortModels.push(m);
    }
  }

  const minOf = (list: ModelQuotaItem[]) => {
    if (list.length === 0) return null;
    let best = list[0];
    for (const item of list) {
      if ((item.remainingFraction ?? 1) < (best.remainingFraction ?? 1)) best = item;
    }
    return {
      pct: Math.max(0, Math.min(100, Math.round((best.remainingFraction ?? 1) * 100))),
      resetLabel: formatQuotaResetShort(best.resetTime),
    };
  };

  const fiveHour = minOf(shortModels.length > 0 ? shortModels : models);
  const breakdown: ComposerQuotaBreakdownItem[] = models.slice(0, 8).map((m) => ({
    label: m.label || m.id,
    remainingPct: Math.max(0, Math.min(100, Math.round((m.remainingFraction ?? 1) * 100))),
    resetLabel: formatQuotaResetShort(m.resetTime),
  }));

  if (!fiveHour && breakdown.length === 0) return null;
  return {
    fiveHourRemainingPct: fiveHour?.pct,
    fiveHourResetLabel: fiveHour?.resetLabel ?? undefined,
    weeklyRemainingPct: undefined,
    weeklyResetLabel: undefined,
    modelBreakdown: breakdown,
  };
}

function rustBtwThreadsToManaged(list: readonly BtwSideThread[]): ManagedBtwThread[] {
  return list.map((thread) => {
    const turns: BtwTurn[] = [];
    let pendingTurn: BtwTurn | null = null;
    for (const msg of thread.messages ?? []) {
      const role = msg.role.trim().toLowerCase();
      const createdAt = Date.parse(msg.createdAt) || Date.now();
      if (role === "user" || role === "you") {
        if (pendingTurn) turns.push(pendingTurn);
        pendingTurn = {
          id: msg.id || makeUid("btw-turn"),
          question: msg.text,
          answer: "",
          createdAt,
        };
      } else if (role === "error") {
        if (pendingTurn) {
          pendingTurn.error = msg.text;
          turns.push(pendingTurn);
          pendingTurn = null;
        } else {
          turns.push({
            id: msg.id || makeUid("btw-turn"),
            question: thread.title || zh.rustBtwThreadsToManaged,
            answer: "",
            error: msg.text,
            createdAt,
          });
        }
      } else {
        if (pendingTurn) {
          pendingTurn.answer = pendingTurn.answer ? `${pendingTurn.answer}\n\n${msg.text}` : msg.text;
          turns.push(pendingTurn);
          pendingTurn = null;
        } else {
          turns.push({
            id: msg.id || makeUid("btw-turn"),
            question: thread.title || zh.rustBtwThreadsToManaged,
            answer: msg.text,
            createdAt,
          });
        }
      }
    }
    if (pendingTurn) turns.push(pendingTurn);
    return {
      id: thread.id,
      title: thread.title,
      turns,
      createdAt: Date.parse(thread.createdAt) || Date.now(),
      parentCascadeId: thread.parentCascadeId,
      sideCascadeId: thread.sideCascadeId ?? null,
      collapsed: thread.collapsed,
      createdAtIso: thread.createdAt || new Date().toISOString(),
      updatedAtIso: thread.updatedAt || new Date().toISOString(),
    };
  });
}

function managedBtwThreadsToRust(list: readonly ManagedBtwThread[]): BtwSideThread[] {
  const nowIso = new Date().toISOString();
  return list.map((thread) => {
    const messages: BtwMessage[] = [];
    for (const turn of thread.turns) {
      const ts = turn.createdAt ? new Date(turn.createdAt).toISOString() : nowIso;
      messages.push({
        id: `${turn.id}:u`,
        role: "user",
        text: turn.question,
        createdAt: ts,
      });
      if (turn.error) {
        messages.push({
          id: `${turn.id}:e`,
          role: "error",
          text: turn.error,
          createdAt: ts,
        });
      } else if (turn.answer.trim()) {
        messages.push({
          id: `${turn.id}:a`,
          role: "assistant",
          text: turn.answer,
          createdAt: ts,
        });
      }
    }
    return {
      id: thread.id,
      parentCascadeId: thread.parentCascadeId,
      sideCascadeId: thread.sideCascadeId ?? null,
      title: thread.title?.trim() || thread.turns[0]?.question?.slice(0, 60) || zh.managedBtwThreadsToRust,
      collapsed: Boolean(thread.collapsed),
      messages,
      createdAt: thread.createdAtIso || nowIso,
      updatedAt: new Date().toISOString(),
    };
  });
}

function OrbitMark() {
  const uid = createUniqueId();
  const idLeft = `ag-leg-l-${uid}`;
  const idRight = `ag-leg-r-${uid}`;
  const idInnerL = `ag-in-l-${uid}`;
  const idInnerR = `ag-in-r-${uid}`;
  const idFoldTop = `ag-fold-t-${uid}`;
  const idFoldL = `ag-fold-l-${uid}`;
  const idFoldR = `ag-fold-r-${uid}`;
  return (
    <svg class="orbit-mark" viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={idLeft} x1="4.4" y1="28.2" x2="18.1" y2="3.6" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#2840e6" />
          <stop offset="52%" stop-color="#4560f8" />
          <stop offset="100%" stop-color="#607cff" />
        </linearGradient>
        <linearGradient id={idRight} x1="16.5" y1="4.9" x2="28.1" y2="28.2" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#4d6bfa" />
          <stop offset="52%" stop-color="#3e8ef7" />
          <stop offset="100%" stop-color="#2ec5f7" />
        </linearGradient>
        <linearGradient id={idInnerL} x1="10.0" y1="27.6" x2="16.0" y2="18.1" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#2238d4" />
          <stop offset="100%" stop-color="#3f5bf2" />
        </linearGradient>
        <linearGradient id={idInnerR} x1="16.0" y1="18.1" x2="22.1" y2="27.6" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#5477ff" />
          <stop offset="100%" stop-color="#379bf6" />
        </linearGradient>
        <linearGradient id={idFoldTop} x1="17.3" y1="8.3" x2="20.7" y2="9.8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#142278" stop-opacity="0.34" />
          <stop offset="55%" stop-color="#142278" stop-opacity="0.10" />
          <stop offset="100%" stop-color="#142278" stop-opacity="0" />
        </linearGradient>
        <linearGradient id={idFoldL} x1="10.4" y1="23.4" x2="14.1" y2="24.8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#101c66" stop-opacity="0.32" />
          <stop offset="100%" stop-color="#101c66" stop-opacity="0" />
        </linearGradient>
        <linearGradient id={idFoldR} x1="21.6" y1="23.4" x2="17.9" y2="24.8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#102d6e" stop-opacity="0.26" />
          <stop offset="100%" stop-color="#102d6e" stop-opacity="0" />
        </linearGradient>
      </defs>
      <path d="M9.21 28.19 L12.46 20.09 L16 17.77 L16 23.72 Z" fill={`url(#${idInnerL})`} />
      <path d="M9.21 28.19 L12.46 20.09 L16 17.77 L16 23.72 Z" fill={`url(#${idFoldL})`} />
      <path d="M16 17.77 L19.54 20.09 L22.79 28.19 L16 23.72 Z" fill={`url(#${idInnerR})`} />
      <path d="M16 17.77 L19.54 20.09 L22.79 28.19 L16 23.72 Z" fill={`url(#${idFoldR})`} />
      <path d="M16 11.25 L18.98 3.81 L28.75 28.19 L22.79 28.19 Z" fill={`url(#${idRight})`} />
      <path d="M16 11.25 L18.98 3.81 L28.75 28.19 L22.79 28.19 Z" fill={`url(#${idFoldTop})`} />
      <path d="M3.25 28.19 L13.02 3.81 L18.98 3.81 L9.21 28.19 Z" fill={`url(#${idLeft})`} />
    </svg>
  );
}

function App() {
  document.documentElement.lang = locale;
  document.title = ui("appTitle");

  const [hosts, setHosts] = createSignal<Host[]>([]);
  const [projects, setProjects] = createSignal<Record<string, string[]>>({});
  const [workspacesByHost, setWorkspacesByHost] = createSignal<Record<string, Workspace[]>>({});
  const [settings, setSettings] = createSignal<AppSettings>(normalizeAppSettings(DEFAULT_APP_SETTINGS));
  const codeFontSettings = createMemo<CodeFontSettings>(
    () => normalizeCodeFontSettings(settings()),
    DEFAULT_CODE_FONT_SETTINGS,
    {
      equals: (a, b) =>
        a.codeFontFamily === b.codeFontFamily &&
        a.codeFontSize === b.codeFontSize &&
        a.codeLineHeight === b.codeLineHeight &&
        a.codeFontLigatures === b.codeFontLigatures,
    },
  );
  const terminalRuntimeSettings = createMemo<EditorTerminalSettings>(
    () => normalizeEditorTerminalSettings(settings()),
    DEFAULT_EDITOR_TERMINAL_SETTINGS,
    {
      equals: (a, b) =>
        a.codeFontFamily === b.codeFontFamily &&
        a.terminalFontFamily === b.terminalFontFamily &&
        a.terminalFontSize === b.terminalFontSize &&
        a.terminalLineHeight === b.terminalLineHeight &&
        a.terminalCursorStyle === b.terminalCursorStyle &&
        a.terminalCursorBlink === b.terminalCursorBlink &&
        a.terminalScrollback === b.terminalScrollback,
    },
  );
  createEffect(() => {
    applyHostThemeTokens(buildCodeCssTokens(codeFontSettings()));
  });
  const [stoppingConflictHost, setStoppingConflictHost] = createSignal("");
  const pendingResume = new Map<string, { projectPath: string; conv: ConversationSummary; workspaceId?: string }>();
  const [selectedHost, selectHost] = createSignal("");
  const [selectedPath, selectPath] = createSignal("");
  const [selectedWorkspaceId, selectWorkspaceId] = createSignal("");
  const [selectedCascade, selectCascade] = createSignal("");
  const [view, setView] = createSignal<"workspace" | "overview" | "settings" | "plugin">("workspace");
  const [activePluginViewKey, setActivePluginViewKey] = createSignal<string | null>(null);
  const [settingsLsTarget, setSettingsLsTarget] = createSignal("");
  const [settingsInitialTab, setSettingsInitialTab] = createSignal<SettingsTab | undefined>(undefined);
  let extensionsFocusNonce = 0;
  const [extensionsFocus, setExtensionsFocus] = createSignal<SettingsExtensionsFocus | null>(null);
  const [remoteStatus, setRemoteStatus] = createSignal<RemoteWorkspaceStatus | null>(null);
  const [disconnectingClientId, setDisconnectingClientId] = createSignal<string | null>(null);
  const [envModalMode, setEnvModalMode] = createSignal<"startup" | "switch" | null>(null);
  const [envSwitchingId, setEnvSwitchingId] = createSignal<string | null>(null);
  const [envSwitchError, setEnvSwitchError] = createSignal<string | null>(null);
  let terminalTaskReqNonce = 0;
  const [terminalTaskReq, setTerminalTaskReq] = createSignal<{
    taskId?: string | null;
    nonce: number;
  } | null>(null);
  const [stoppingBgTasks, setStoppingBgTasks] = createSignal(false);
  const [overviewInit, setOverviewInit] = createSignal<{
    subTab?: OverviewSubTab;
    eventFilter?: OverviewEventFilter;
    modelsMode?: OverviewModelsMode;
  }>({});

  const [sshModalOpen, setSshModalOpen] = createSignal(false);
  const [editingHost, setEditingHost] = createSignal<Host | null>(null);

  const [hostKeyModal, setHostKeyModal] = createSignal<HostKeyQueueItem | null>(null);
  const [hostKeyBusy, setHostKeyBusy] = createSignal(false);
  const [hostKeyError, setHostKeyError] = createSignal("");
  const hostKeyQueue: HostKeyQueueItem[] = [];

  const [sshAuthQueue, setSshAuthQueue] = createSignal(createEmptySshAuthQueue());
  const [sshAuthBusy, setSshAuthBusy] = createSignal(false);
  const [sshAuthError, setSshAuthError] = createSignal("");

  const [collapsed, setCollapsed] = createStore<Record<string, boolean>>({});
  const [sessions, setSessions] = createStore<Record<string, HostSessionState>>({});
  const [history, setHistory] = createStore<
    Record<string, { items: ConversationSummary[]; loading?: boolean; error?: string }>
  >({});
  const [chats, setChats] = createStore<Record<string, Chat>>({});
  const [reconnectingCascade, setReconnectingCascade] = createSignal("");
  const [workspaceModal, setWorkspaceModal] = createSignal<WorkspaceModalMode | null>(null);
  const [importError, setImportError] = createSignal("");
  const [callback, setCallback] = createSignal("");
  const [drafts, setDrafts] = createStore<Record<string, string>>({});
  const [orderedDrafts, setOrderedDrafts] = createStore<Record<string, OrderedDraft | undefined>>({});
  const [composerImages, setComposerImages] = createStore<Record<string, ComposerImageAttachment[]>>({});
  const [composerQuotes, setComposerQuotes] = createStore<Record<string, ComposerQuoteAttachment[]>>({});
  const [composerPastes, setComposerPastes] = createStore<Record<string, PastedTextCapsule[]>>({});
  const [failedComposerDrafts, setFailedComposerDrafts] = createStore<Record<string, FailedComposerDraft[] | undefined>>({});
  const [queues, setQueues] = createStore<Record<string, QueuedMessage[]>>({});
  const [queuedEdit, setQueuedEdit] = createSignal<{ key: string; id: string; token: symbol }>();
  const [resendingKeys, setResendingKeys] = createSignal<ReadonlySet<string>>(new Set());
  const isResending = (key: string) => resendingKeys().has(key);
  const activeResends = new Map<
    string,
    {
      targetStarted: boolean;
      prevYouCount: number;
      sawLiveRunning: boolean;
    }
  >();
  const hasResendingCascade = (host: string, cascadeId: string) => {
    if (!host || !cascadeId) return false;
    for (const key of resendingKeys()) {
      try {
        const [itemHost, , itemCascade] = JSON.parse(key) as [string, string, string];
        if (itemHost === host && itemCascade === cascadeId) return true;
      } catch {
        // Ignore malformed keys
      }
    }
    return false;
  };
  const canSendQueuedMessageNow = (key: string, initialCascade: string) =>
    !isResending(key) && !(isTemporaryCascadeId(initialCascade) && Boolean(chats[key]?.pending));
  const heldRestoredQueue = new Set<string>();
  const [draftStorageReady, setDraftStorageReady] = createSignal(false);
  let draftSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let draftSaveChain = Promise.resolve();
  let persistedDraftRevision: string | undefined;
  let persistedDraftContents = "{}";
  const [pendingUserEcho, setPendingUserEcho] = createStore<
    Record<string, { text: string; images: MessageImage[]; prevYouCount: number } | null>
  >({});
  const dispatchQueueHead = createQueueDispatcher<QueuedMessage>(
    (key) => queues[key],
    (key, update) => setQueues(key, update),
    (key, item) => !heldRestoredQueue.has(item.id) && !isQueuedItemEditing(key, item.id),
  );
  const [selectedEffort, setSelectedEffort] = createSignal<ReasoningEffort>("medium");

  const [workbenches, setWorkbenches] = createSignal<{ host: string; project: string }[]>([]);
  const [workspaceMode, setWorkspaceMode] = createSignal<"agent" | "ide">(readStoredMode());
  const [compactRailOpen, setCompactRailOpen] = createSignal(false);
  let compactRailToggle: HTMLButtonElement | undefined;
  let shellRef: HTMLDivElement | undefined;
  let workspaceRef: HTMLDivElement | undefined;
  let workspaceRail: HTMLElement | undefined;
  const [railOpen, setRailOpen] = createSignal(true);
  const compactRailQuery = window.matchMedia("(max-width: 960px)");
  const [isCompactRail, setIsCompactRail] = createSignal(compactRailQuery.matches);
  function handleCompactRailResize(event: MediaQueryListEvent) {
    setIsCompactRail(event.matches);
    if (!event.matches) setCompactRailOpen(false);
  }
  const railCollapsed = () =>
    isCompactRail() && view() === "workspace" ? !compactRailOpen() : !railOpen();
  let railDragStart = 0;
  let railDragDraft = 0;
  let splitDragStart = 0;
  let splitDragDraft = 0;
  let splitDragMode: "agent" | "ide" = "agent";
  onMount(() => compactRailQuery.addEventListener("change", handleCompactRailResize));
  onCleanup(() => compactRailQuery.removeEventListener("change", handleCompactRailResize));
  createEffect(() => {
    view();
    setCompactRailOpen(false);
  });
  const [railWidth, setRailWidth] = createSignal<number>(
    readStoredWidth(STORAGE_RAIL_WIDTH, DEFAULT_RAIL_WIDTH, 196, 360),
  );
  const [inspectorWidth, setInspectorWidth] = createSignal<number>(
    readStoredWidth(STORAGE_INSPECTOR_WIDTH, DEFAULT_INSPECTOR_WIDTH, 320, 860),
  );
  const [browserInspectorWidth, setBrowserInspectorWidth] = createSignal<number>(
    readStoredWidth(
      STORAGE_BROWSER_INSPECTOR_WIDTH,
      DEFAULT_BROWSER_INSPECTOR_WIDTH,
      320,
      MAX_BROWSER_INSPECTOR_WIDTH,
    ),
  );
  const [browserExpanded, setBrowserExpanded] = createSignal(false);
  let railOpenBeforeBrowserExpand: boolean | null = null;
  const [browserBadge, setBrowserBadge] = createSignal<BrowserWorkbenchBadgeState>({
    tabCount: 0,
    aiControlling: false,
    unreadErrors: 0,
  });
  const [browserActivated, setBrowserActivated] = createSignal(false);
  const [browserAiActivitySeq, setBrowserAiActivitySeq] = createSignal(0);
  let browserOpenUrlNonce = 0;
  const [browserOpenUrlRequest, setBrowserOpenUrlRequest] = createSignal<BrowserOpenUrlRequest | null>(null);
  const [terminalServersByScope, setTerminalServersByScope] = createSignal<
    Record<string, DetectedLocalServer[]>
  >({});
  let userDismissedBrowserRevealSession: string | null = null;
  let hasAutoRevealedBrowserSession: string | null = null;
  const pendingBrowserMigrations = new Map<string, Promise<void>>();
  let browserSessionMigrationTail: Promise<void> = Promise.resolve();

  function migrateBrowserSessionKey(fromSessionKey: string, toSessionKey: string) {
    const fromKey = normalizeBrowserSessionKey(fromSessionKey);
    const toKey = normalizeBrowserSessionKey(toSessionKey);
    if (!fromSessionKey || !toSessionKey || fromKey === toKey) return;
    const pairKey = `${fromKey}\u0000${toKey}`;
    const nextPromise = browserSessionMigrationTail.then(async () => {
      await localInvoke<BrowserTabListView>("browser_session_migrate", {
        fromSessionKey: fromKey,
        toSessionKey: toKey,
      }).catch(() => {});
      if (isRemoteWorkspaceConnected()) {
        await invoke<BrowserTabListView>("browser_session_migrate", {
          fromSessionKey: fromKey,
          toSessionKey: toKey,
        }).catch(() => {});
      }
    });
    browserSessionMigrationTail = nextPromise;
    pendingBrowserMigrations.set(pairKey, nextPromise);
    void nextPromise.finally(() => {
      if (pendingBrowserMigrations.get(pairKey) === nextPromise) {
        pendingBrowserMigrations.delete(pairKey);
      }
    });
  }

  function consumeBrowserSessionMigration(
    fromSessionKey: string,
    toSessionKey: string,
  ): Promise<void> | null {
    const pairKey = `${normalizeBrowserSessionKey(fromSessionKey)}\u0000${normalizeBrowserSessionKey(toSessionKey)}`;
    const pending = pendingBrowserMigrations.get(pairKey) ?? null;
    if (pending) pendingBrowserMigrations.delete(pairKey);
    return pending;
  }

  function waitForBrowserSessionMigration(): Promise<void> {
    return browserSessionMigrationTail;
  }

  function openUrlInBuiltInBrowser(rawUrl: string) {
    const trimmed = (rawUrl ?? "").trim();
    if (!trimmed) return;
    setView("workspace");
    userDismissedBrowserRevealSession = null;
    setBrowserActivated(true);
    selectPanel("Browser");
    setBrowserOpenUrlRequest({ url: trimmed, nonce: ++browserOpenUrlNonce });
  }

  function prefillChatPromptInComposer(prompt: string) {
    const trimmed = (prompt ?? "").trim();
    if (!trimmed) return;
    const key = chatKey();
    const draft = readComposerDraft(key);
    const existing = draft.rawText.trim();
    const joined = existing ? `${draft.rawText.trimEnd()}\n\n${trimmed}` : trimmed;
    writeComposerDraft(key, updateDraftText(draft, joined, "append"));
    setView("workspace");
    if (isCompactRail() && workspaceMode() === "agent" && inspector()) {
      setInspector(false);
    }
    queueMicrotask(() => {
      if (chatKey() === key) composerInputRef?.focus();
    });
  }

  async function releaseBrowserHumanTakeoverForSession(sessionKey: string) {
    const normalized = normalizeBrowserSessionKey(sessionKey);
    if (!normalized) return;
    let released = 0;
    const localCount = await localInvoke<number>("browser_control_release_session", {
      sessionKey: normalized,
    }).catch(() => 0);
    if (typeof localCount === "number" && Number.isFinite(localCount)) {
      released += localCount;
    }
    if (isRemoteWorkspaceConnected()) {
      const remoteCount = await invoke<number>("browser_control_release_session", {
        sessionKey: normalized,
      }).catch(() => 0);
      if (typeof remoteCount === "number" && Number.isFinite(remoteCount)) {
        released += remoteCount;
      }
    }
    if (released > 0) {
      showToast(browserPanelText.interlockAutoReleasedToast, "info");
    }
  }

  function endBrowserAiLeaseForSession(sessionKey: string) {
    const normalized = normalizeBrowserSessionKey(sessionKey);
    if (!normalized) return;
    void localInvoke<number>("browser_control_end_ai_lease", {
      sessionKey: normalized,
    }).catch(() => {});
    if (isRemoteWorkspaceConnected()) {
      void invoke<number>("browser_control_end_ai_lease", {
        sessionKey: normalized,
      }).catch(() => {});
    }
  }
  const [ideChatWidth, setIdeChatWidth] = createSignal<number>(
    readStoredWidth(STORAGE_IDE_CHAT_WIDTH, DEFAULT_IDE_CHAT_WIDTH, 380, 680),
  );
  const [browserSessionAutoAllowByConv, setBrowserSessionAutoAllowByConv] = createSignal<
    Record<string, boolean>
  >({});
  const [query, setQuery] = createSignal("");
  const [tab, setTab] = createSignal<WorkbenchTab>(
    normalizeWorkbenchTab(readStoredMode() === "ide" ? "Files" : "Git"),
  );
  const [gitSubTab, setGitSubTab] = createSignal<GitSubTab>("repo");
  let gitSubTabManuallyChosen = false;
  const [inspector, setInspector] = createSignal(window.innerWidth >= 1050);
  const [terminalCount, setTerminalCount] = createSignal(0);
  const [messageListEl, setMessageListEl] = createSignal<HTMLDivElement | undefined>();

  // Phase 1-3 modals, find bar, context menus, telemetry & side state
  const [globalSearchOpen, setGlobalSearchOpen] = createSignal(false);
  const [chatFindOpen, setChatFindOpen] = createSignal(false);
  const [quickOpenVisible, setQuickOpenVisible] = createSignal(false);
  const [sidebarPreviewPath, setSidebarPreviewPath] = createSignal<string | null>(null);
  const [artifactModalPath, setArtifactModalPath] = createSignal<string | null>(null);
  const [previewHistoryByScope, setPreviewHistoryByScope] = createStore<Record<string, PreviewEntry[]>>({});
  const [fileSidebarModeReq, setFileSidebarModeReq] = createSignal<{
    mode: "tree" | "search";
    nonce: number;
  } | null>(null);
  const [localLsStatus, setLocalLsStatus] = createSignal<LsStatus | null>(null);
  const [localLsProbing, setLocalLsProbing] = createSignal(false);
  const [localLsProbeError, setLocalLsProbeError] = createSignal<string | null>(null);
  const [lightboxItem, setLightboxItem] = createSignal<LightboxItem | null>(null);
  const [activeSubagent, setActiveSubagent] = createSignal<ActiveSubagentView | null>(null);
  const [subagentScrollEl, setSubagentScrollEl] = createSignal<HTMLDivElement | undefined>(undefined);
  const [nativeSuggestionCache, setNativeSuggestionCache] = createSignal<Record<string, string[]>>({});
  const [nativeSuggestionUnsupportedHosts, setNativeSuggestionUnsupportedHosts] = createSignal<Set<string>>(new Set());
  const nativeSuggestionInFlight = new Set<string>();
  const nativeSuggestionRetried = new Set<string>();
  const [nativeSuggestionRetryTick, setNativeSuggestionRetryTick] = createSignal(0);
  function clearNativeSuggestionHostState(host?: string) {
    setNativeSuggestionUnsupportedHosts((prev) => resetNativeSuggestionHostState(prev, host));
    if (!host) {
      nativeSuggestionRetried.clear();
      setNativeSuggestionCache({});
      return;
    }
    const prefix = `${host}:`;
    for (const k of Array.from(nativeSuggestionRetried)) {
      if (k.startsWith(prefix)) nativeSuggestionRetried.delete(k);
    }
    setNativeSuggestionCache((prev) => {
      let changed = false;
      const next: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  }
  const [accountAuthModalHost, setAccountAuthModalHost] = createSignal<string | null>(null);
  const [accountBusyHost, setAccountBusyHost] = createSignal<string | null>(null);
  const [openFileRequest, setOpenFileRequest] = createSignal<OpenFileRequest | null>(null);
  const [closeFileTabSeq, setCloseFileTabSeq] = createSignal(0);
  const [closeTerminalTabSeq, setCloseTerminalTabSeq] = createSignal(0);
  const [closeBrowserTabSeq, setCloseBrowserTabSeq] = createSignal(0);
  const [recentFilesByProject, setRecentFilesByProject] = createStore<Record<string, string[]>>({});
  const fileCandidates = createFileCandidateService(({ host, project, roots, query }, refresh) =>
    invoke<FileCandidate[]>("search_file_candidates", {
      host,
      project,
      roots: roots && roots.length > 1 ? roots : null,
      query,
      refresh,
    }),
  );
  const [slashCommandsByScope, setSlashCommandsByScope] = createStore<Record<string, SlashCommandItem[]>>({});
  const [gitSummaryByProject, setGitSummaryByProject] = createStore<Record<string, GitStatusSummary | null>>({});
  const [quotaByHost, setQuotaByHost] = createStore<Record<string, UserQuotaSummary | null>>({});
  const [usageDashboardByHost, setUsageDashboardByHost] = createStore<
    Record<string, UsageDashboardData | null>
  >({});
  const [lsMemoryByHost, setLsMemoryByHost] = createStore<Record<string, LsMemoryInfo | null>>({});
  const [gitDiffPreview, setGitDiffPreview] = createSignal<{
    host: string;
    project: string;
    item: FileDiffItem;
  } | null>(null);
  const [selectedDiffPath, setSelectedDiffPath] = createSignal<string | undefined>(undefined);
  const [fileMenuState, setFileMenuState] = createSignal<{
    anchor: ContextMenuAnchor;
    info: FileLinkInfo;
  } | null>(null);

  // Per-chat goals (/goal), approval overrides, /btw side threads, unread notifications, stall tick, toast
  const [goalVersion, setGoalVersion] = createSignal(0);
  const [conversationApprovalOverrides, setConversationApprovalOverrides] =
    createSignal<ConversationApprovalOverrides>(loadConversationApprovalOverrides());
  const [btwThreads, setBtwThreads] = createStore<Record<string, ManagedBtwThread[]>>({});
  const [unreadMap, setUnreadMap] = createSignal<Record<string, UnreadEntry>>({});
  const [windowFocused, setWindowFocused] = createSignal(
    typeof document !== "undefined" ? !document.hidden && document.hasFocus() : true,
  );
  const [documentHidden, setDocumentHidden] = createSignal(
    typeof document !== "undefined" ? document.hidden : false,
  );
  const notificationSoundDebouncer = createSoundDebouncer(1000);
  const [stallNowMs, setStallNowMs] = createSignal(Date.now());
  const [chatHydrating, setChatHydrating] = createSignal(false);
  const [toast, setToast] = createSignal<ToastMessage | null>(null);
  const [nativeDropPoint, setNativeDropPoint] = createSignal<{ x: number; y: number }>();
  let nativeComposerDrop: Parameters<NonNullable<ChatComposerProps["nativeDropRef"]>>[0];

  const panelOpen = () => workspaceMode() === "ide" || inspector();
  const filesVisible = () => view() === "workspace" && panelOpen() && tab() === "Files";

  let dialogTrigger: HTMLElement | undefined;
  let openProjectButton: HTMLButtonElement | undefined;
  let composerInputRef: HTMLElement | undefined;
  let loadSeq = 0;
  let openFileNonce = 0;
  let fileSidebarModeNonce = 0;
  let btwLoadSeq = 0;
  const btwCancelledTurns = new Set<string>();
  let toastSeq = 0;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let closeGuardBusy = false;
  let didAutoConnect = false;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const conflictTimers = new Map<string, ReturnType<typeof setInterval>>();
  const dismissedRuntimeConflict = new Map<string, number>();
  const epochs = new Map<string, number>();
  const slashFetchInflight = new Set<string>();
  const historySyncInflight = new Set<string>();
  const lastAutoSyncedUncoveredSig = new Map<string, string>();
  type WorkspaceSyncQueueEntry = {
    inflight: Promise<Workspace[]> | null;
    dirty: boolean;
    hasNextEpoch: boolean;
    nextEpoch: number | undefined;
    nextPromise: Promise<Workspace[]> | null;
    resolveNext: ((list: Workspace[]) => void) | null;
    rejectNext: ((err: unknown) => void) | null;
  };
  const workspaceSyncQueues = new Map<string, WorkspaceSyncQueueEntry>();
  const autoApprovedByConversation = new Map<string, Set<string>>();
  const conversationApprovalSyncQueue = createConversationApprovalSyncQueue(
    async (host, cascadeId, effectivePolicy) => {
      if (
        !host ||
        !isPersistedApprovalCascadeId(cascadeId) ||
        sessions[hostKey(host)]?.phase !== "online"
      ) {
        return;
      }
      await invoke<boolean>("set_conversation_approval_policy", {
        host,
        cascadeId,
        effectivePolicy,
      });
    },
  );

  function updateConversationApprovalOverrides(
    updater: (prev: ConversationApprovalOverrides) => ConversationApprovalOverrides,
  ) {
    let changed = false;
    let updated: ConversationApprovalOverrides | undefined;
    setConversationApprovalOverrides((prev) => {
      const next = updater(prev);
      if (next !== prev) {
        changed = true;
        updated = next;
      }
      return next;
    });
    if (changed && updated) {
      saveConversationApprovalOverrides(updated);
    }
  }

  function migrateConversationApproval(host: string, fromCascade: string, toCascade: string) {
    updateConversationApprovalOverrides((prev) =>
      migrateConversationApprovalOverride(prev, host, fromCascade, toCascade),
    );
    const fromKey = conversationApprovalKey(host, fromCascade);
    const toKey = conversationApprovalKey(host, toCascade);
    if (fromKey && toKey && browserSessionAutoAllowByConv()[fromKey]) {
      setBrowserSessionAutoAllowByConv((prev) => {
        const next = { ...prev, [toKey]: true };
        delete next[fromKey];
        return next;
      });
    }
  }

  function copyConversationApproval(host: string, fromCascade: string, toCascade: string) {
    updateConversationApprovalOverrides((prev) =>
      copyConversationApprovalOverride(prev, host, fromCascade, toCascade),
    );
  }

  function clearDeletedConversationApprovals(host: string, deleted: ReadonlySet<string>) {
    for (const cascadeId of deleted) {
      const convKey = conversationApprovalKey(host, cascadeId);
      if (convKey) autoApprovedByConversation.delete(convKey);
      conversationApprovalSyncQueue.clearConversation(host, cascadeId);
    }
    setBrowserSessionAutoAllowByConv((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const cascadeId of deleted) {
        const convKey = conversationApprovalKey(host, cascadeId);
        if (convKey && Object.hasOwn(next, convKey)) {
          delete next[convKey];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    updateConversationApprovalOverrides((prev) =>
      deleteConversationApprovalOverrides(prev, host, deleted),
    );
  }

  function clearHostConversationApprovals(host: string) {
    if (!host) return;
    conversationApprovalSyncQueue.clearHost(host);
    for (const convKey of [...autoApprovedByConversation.keys()]) {
      const parsed = parseConversationApprovalKey(convKey);
      if (parsed && parsed[0] === host) {
        autoApprovedByConversation.delete(convKey);
      }
    }
    setBrowserSessionAutoAllowByConv((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        const parsed = parseConversationApprovalKey(k);
        if (parsed && parsed[0] === host) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
    updateConversationApprovalOverrides((prev) =>
      clearHostConversationApprovalOverrides(prev, host),
    );
  }

  function isBrowserSessionAutoAllowed(host: string, cascadeId: string): boolean {
    const key = conversationApprovalKey(host, cascadeId);
    return Boolean(key && browserSessionAutoAllowByConv()[key]);
  }

  function enableBrowserSessionAutoAllow(host: string, project: string, cascadeId: string) {
    if (!host || !cascadeId) return;
    const key = conversationApprovalKey(host, cascadeId);
    if (!key) return;
    setBrowserSessionAutoAllowByConv((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
    reevaluateActiveConversationApprovals(host, project, cascadeId);
  }

  function enforceConversationApprovalPolicy(
    host: string,
    project: string,
    cascadeId: string,
    approvals: readonly PendingApproval[],
    prevApprovals: readonly PendingApproval[],
  ): { shouldNotifyManual: boolean } {
    if (!host || !cascadeId || approvals.length === 0) {
      return { shouldNotifyManual: false };
    }
    const { autoApprove, requireManual } = evaluateConversationApprovals({
      overrides: conversationApprovalOverrides(),
      host,
      cascadeId,
      globalDefault: settings().approvalPolicy,
      approvals,
      browserSessionAutoAllow: isBrowserSessionAutoAllowed(host, cascadeId),
    });
    if (autoApprove.length > 0) {
      const convKey = conversationApprovalKey(host, cascadeId);
      let seen = autoApprovedByConversation.get(convKey);
      if (!seen) {
        if (autoApprovedByConversation.size >= 200) {
          const oldestKey = autoApprovedByConversation.keys().next().value;
          if (oldestKey !== undefined) autoApprovedByConversation.delete(oldestKey);
        }
        seen = new Set<string>();
        autoApprovedByConversation.set(convKey, seen);
      }
      for (const item of autoApprove) {
        const aKey = approvalKey(item);
        if (seen.has(aKey)) continue;
        seen.add(aKey);
        const scopedSeen = seen;
        void invoke("respond_approval", {
          host,
          project,
          cascadeId,
          response: {
            trajectoryId: item.trajectoryId,
            stepIndex: item.stepIndex,
            variant: item.variant,
            confirm: true,
            ...(item.variant === "runCommand" && item.commandLine
              ? { proposedCommandLine: item.commandLine, submittedCommandLine: item.commandLine }
              : {}),
            ...(item.pathUri ? { pathUri: item.pathUri } : {}),
            ...(item.supportsScope ? { scope: "PERMISSION_SCOPE_ONCE" } : {}),
          },
        }).catch(() => {
          scopedSeen.delete(aKey);
        });
      }
    }
    return {
      shouldNotifyManual: hasNewManualApproval(prevApprovals, requireManual, approvalKey),
    };
  }

  function showToast(text: string, kind: "info" | "success" | "error" = "info", action?: ToastAction) {
    const id = ++toastSeq;
    setToast({ id, kind, text, action });
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      setToast((prev) => (prev?.id === id ? null : prev));
    }, action ? 6000 : 2600);
  }

  const projectPaths = (alias: string): string[] => (Object.hasOwn(projects(), alias) ? projects()[alias] : []);
  const hostWorkspaces = (alias: string): Workspace[] => {
    const map = workspacesByHost();
    if (Object.hasOwn(map, alias)) return map[alias];
    return workspacesFromLegacyProjects(projectPaths(alias));
  };
  const matches = (value: string) => value.toLowerCase().includes(query().trim().toLowerCase());
  const current = createMemo(() => hosts().find((host) => host.alias === selectedHost()));
  const session = () => sessions[hostKey(selectedHost())] ?? { phase: "offline" as Phase };
  const hostHistory = (host: string) => history[hostKey(host)] ?? { items: [] };

  const activeWorkspace = createMemo<Workspace | undefined>(() => {
    const host = selectedHost();
    if (!host) return undefined;
    const list = hostWorkspaces(host);
    const wsId = selectedWorkspaceId();
    if (wsId) {
      const byId = list.find((w) => w.id === wsId);
      if (byId) return byId;
    }
    const path = selectedPath();
    if (!path) return undefined;
    const norm = normalizeWorkspacePathKey(path);
    return (
      list.find((w) => normalizeWorkspacePathKey(w.primaryPath) === norm) ??
      list.find((w) => w.paths.some((p) => normalizeWorkspacePathKey(p) === norm))
    );
  });

  const activeWorkspacePaths = createMemo<string[]>(() => {
    const ws = activeWorkspace();
    if (ws && ws.paths.length > 0) return ws.paths;
    const p = selectedPath();
    return p ? [p] : [];
  });

  function workspaceDisplayName(host: string, ws: Workspace): string {
    if (ws.paths.length === 1) {
      const alias = projectAliasFor(host, ws.primaryPath);
      if (alias) return alias;
    }
    return ws.name || basename(ws.primaryPath);
  }

  const activeWorkspaceDisplayName = createMemo<string>(() => {
    const ws = activeWorkspace();
    if (ws) return workspaceDisplayName(selectedHost(), ws);
    const p = selectedPath();
    return p ? projectAliasFor(selectedHost(), p) || basename(p) : "";
  });

  function workspaceRootsFor(host: string, project: string): string[] {
    if (host === selectedHost()) {
      const active = activeWorkspace();
      if (active && normalizeWorkspacePathKey(active.primaryPath) === normalizeWorkspacePathKey(project)) {
        return active.paths;
      }
    }
    const list = hostWorkspaces(host);
    const norm = normalizeWorkspacePathKey(project);
    const matched =
      list.find((w) => normalizeWorkspacePathKey(w.primaryPath) === norm) ??
      list.find((w) => w.paths.some((p) => normalizeWorkspacePathKey(p) === norm));
    return matched?.paths.length ? matched.paths : project ? [project] : [];
  }

  function projectAliasFor(host: string, projectPath: string): string | undefined {
    const map = settings().projectAliases?.[host];
    if (!map) return undefined;
    if (Object.hasOwn(map, projectPath)) return map[projectPath];
    const target = normalizePath(projectPath);
    for (const [k, v] of Object.entries(map)) {
      if (normalizePath(k) === target) return v;
    }
    return undefined;
  }

  function isProjectPinned(host: string, projectPath: string, workspaceId?: string): boolean {
    const list = settings().pinnedProjects?.[host];
    if (!list?.length) return false;
    if (workspaceId && list.includes(workspaceId)) return true;
    const target = normalizePath(projectPath);
    return list.some((p) => normalizePath(p) === target);
  }

  function collapsedProjectSetForHost(host: string): Set<string> {
    const stored = settings().collapsedProjects?.[host] ?? [];
    if (stored.length === 0) return new Set();
    const normSet = new Set(stored.map(normalizePath));
    const result = new Set<string>(stored);
    for (const ws of hostWorkspaces(host)) {
      if (stored.includes(ws.id) || normSet.has(normalizePath(ws.primaryPath))) {
        result.add(ws.id);
        result.add(ws.primaryPath);
      }
    }
    return result;
  }

  const visibleHosts = createMemo(() =>
    hosts().filter(
      (host) =>
        matches(host.label) ||
        matches(host.alias) ||
        hostWorkspaces(host.alias).some(
          (ws) =>
            matches(workspaceDisplayName(host.alias, ws)) ||
            ws.paths.some((p) => matches(p)),
        ) ||
        hostHistory(host.alias).items.some((conv) => matches(conv.title)),
    ),
  );

  const globalApprovalPolicy = createMemo(() =>
    normalizeApprovalPolicy(settings().approvalPolicy, "ask"),
  );
  const activeConversationApproval = createMemo(() =>
    resolveConversationApprovalPolicy(
      conversationApprovalOverrides(),
      selectedHost(),
      selectedCascade(),
      settings().approvalPolicy,
    ),
  );

  function syncConversationApprovalToLs(
    host: string,
    cascadeId: string,
    effectivePolicy: ApprovalPolicy,
  ) {
    if (
      !host ||
      !isPersistedApprovalCascadeId(cascadeId) ||
      sessions[hostKey(host)]?.phase !== "online"
    ) {
      return;
    }
    conversationApprovalSyncQueue.enqueue(host, cascadeId, effectivePolicy);
  }

  function reevaluateActiveConversationApprovals(
    host: string,
    project: string,
    cascadeId: string,
  ) {
    if (
      !host ||
      !isPersistedApprovalCascadeId(cascadeId) ||
      sessions[hostKey(host)]?.phase !== "online"
    ) {
      return;
    }
    const key = makeChatKey(host, project, cascadeId);
    const currentApprovals = chats[key]?.approvals ?? [];
    if (currentApprovals.length > 0) {
      enforceConversationApprovalPolicy(
        host,
        project,
        cascadeId,
        currentApprovals,
        currentApprovals,
      );
    }
  }

  function setActiveConversationApprovalPolicy(nextOverride: ConversationApprovalOverride) {
    const host = selectedHost();
    if (!host) return;
    const project = selectedPath();
    const currentCascade = selectedCascade();
    const cascadeId = currentCascade || ensureTempCascade(host, project, false);
    if (!cascadeId) return;
    if (!currentCascade) {
      migrateBrowserSessionKey(
        makeChatKey(host, project, ""),
        makeChatKey(host, project, cascadeId),
      );
      selectCascade(cascadeId);
    }
    updateConversationApprovalOverrides((prev) =>
      setConversationApprovalOverride(prev, host, cascadeId, nextOverride),
    );
    if (isPersistedApprovalCascadeId(cascadeId)) {
      const { effectivePolicy } = resolveConversationApprovalPolicy(
        conversationApprovalOverrides(),
        host,
        cascadeId,
        settings().approvalPolicy,
      );
      syncConversationApprovalToLs(host, cascadeId, effectivePolicy);
      reevaluateActiveConversationApprovals(host, project, cascadeId);
    }
  }

  createEffect(
    on(
      globalApprovalPolicy,
      (nextGlobalPolicy) => {
        const overrides = conversationApprovalOverrides();
        const activeHost = selectedHost();
        const activeProject = selectedPath();
        const activeCascade = selectedCascade();

        const cachedChats: ChatApprovalCacheEntry[] = [];
        for (const [key, entry] of Object.entries(chats)) {
          if (!entry) continue;
          const parsed = parseChatKey(key);
          if (!parsed) continue;
          const [host, project, cascadeId] = parsed;
          cachedChats.push({
            host,
            project,
            cascadeId,
            pending: Boolean(entry.pending),
            approvalCount: entry.approvals?.length ?? 0,
          });
        }

        const historyItems: HistoryApprovalEntry[] = [];
        for (const host of hosts()) {
          if (sessions[hostKey(host.alias)]?.phase !== "online") continue;
          const items = history[hostKey(host.alias)]?.items ?? [];
          for (const item of items) {
            historyItems.push({
              host: host.alias,
              cascadeId: item.cascadeId,
              status: item.status,
            });
          }
        }

        const targets = collectGlobalApprovalSyncTargets({
          overrides,
          globalDefault: nextGlobalPolicy,
          active: activeHost
            ? { host: activeHost, project: activeProject, cascadeId: activeCascade }
            : null,
          cachedChats,
          historyItems,
        });

        for (const target of targets) {
          syncConversationApprovalToLs(target.host, target.cascadeId, nextGlobalPolicy);
          for (const project of target.reevaluateProjects) {
            reevaluateActiveConversationApprovals(target.host, project, target.cascadeId);
          }
        }
      },
      { defer: true },
    ),
  );

  const activeTempByProject = new Map<string, string>();
  const activePersistedCascade = () => persistedCascadeId(selectedCascade());
  const chatKey = () => makeChatKey(selectedHost(), selectedPath(), selectedCascade());
  createEffect(on(chatKey, closeCompactRail, { defer: true }));
  createEffect(
    on(
      chatKey,
      () => {
        userDismissedBrowserRevealSession = null;
        hasAutoRevealedBrowserSession = null;
      },
      { defer: true },
    ),
  );
  createEffect(() => {
    if (tab() === "Browser" || browserBadge().tabCount > 0 || browserBadge().aiControlling) {
      setBrowserActivated(true);
    }
  });
  let idleBrowserSessionSyncSeq = 0;
  createEffect(() => {
    const key = normalizeBrowserSessionKey(chatKey());
    const host = selectedHost();
    if (!host || browserActivated()) return;
    const seq = ++idleBrowserSessionSyncSeq;
    void (async () => {
      await waitForBrowserSessionMigration();
      if (seq !== idleBrowserSessionSyncSeq || browserActivated()) return;
      try {
        const res = await localInvoke<BrowserTabListView>("browser_session_set", {
          sessionKey: key,
        });
        if (isRemoteWorkspaceConnected()) {
          void invoke<BrowserTabListView>("browser_session_set", { sessionKey: key }).catch(() => {});
        }
        if (seq !== idleBrowserSessionSyncSeq || browserActivated()) return;
        const count = Array.isArray(res?.tabs) ? res.tabs.length : 0;
        if (count > 0 || browserBadge().tabCount > 0) {
          setBrowserBadge((prev) => ({ ...prev, tabCount: count }));
        }
      } catch {
        // Ignore when browser manager is not yet ready during early startup
      }
    })();
  });

  function isTempChatEmpty(host: string, project: string, tempId: string): boolean {
    const key = makeChatKey(host, project, tempId);
    const c = chats[key];
    return !c?.pending && !c?.messages?.length && !pendingUserEcho[key] &&
      !hasComposerDraftContent(readComposerDraft(key)) &&
      !(queues[key]?.length) &&
      !(failedComposerDrafts[key]?.length);
  }

  function ensureTempCascade(host: string, project: string, forceFresh = false): string {
    if (!host) return "";
    const scope = makeProjectScopeKey(host, project);
    if (!forceFresh) {
      const existing = activeTempByProject.get(scope);
      if (existing) return existing;
      const restored = findRestoredTemporaryCascadeId(Object.keys(storedDraftScopes()), host, project);
      if (restored) {
        activeTempByProject.set(scope, restored);
        return restored;
      }
    }
    const created = createTemporaryCascadeId(() => makeUid("temp"));
    activeTempByProject.set(scope, created);
    return created;
  }

  function closeCompactRail() {
    if (!compactRailOpen()) return;
    setCompactRailOpen(false);
    queueMicrotask(() => restoreOverlayFocus(compactRailToggle));
  }

  function toggleCompactRail() {
    if (compactRailOpen()) {
      closeCompactRail();
    } else {
      setCompactRailOpen(true);
      queueMicrotask(() => restoreOverlayFocus(workspaceRail));
    }
  }

  function toggleRail() {
    if (isCompactRail()) {
      toggleCompactRail();
    } else {
      setRailOpen((prev) => !prev);
    }
  }
  const chat = () => chats[chatKey()];
  const sentComposerPrompts = createMemo(() => (chat()?.messages ?? [])
    .filter((message) => message.role === "you")
    .map((message) => message.images?.length
      ? composerDraftFromMessageEdit(message.text, message.images, () => makeUid("recalled-image"))
      : message.text));
  const isConfiguredProject = createMemo(() => {
    const host = selectedHost();
    const path = selectedPath();
    if (activeWorkspace()) return true;
    return !!path && projectPaths(host).includes(path);
  });
  const activeConversation = createMemo(() => {
    const id = activePersistedCascade();
    if (!id) return undefined;
    return hostHistory(selectedHost()).items.find((item) => item.cascadeId === id);
  });
  const activeTitle = createMemo(() => {
    const conv = activeConversation();
    if (conv) return conv.title || t.sidebar.untitledConversation;
    return activePersistedCascade() ? t.sidebar.untitledConversation : t.chat.newConversationTitle;
  });
  const allConfiguredProjectPaths = (alias: string): string[] =>
    Array.from(
      new Set([...projectPaths(alias), ...hostWorkspaces(alias).flatMap((w) => w.paths)]),
    );
  const canStartNewChat = () =>
    canStartNewChatOnHost({ host: selectedHost(), phase: session().phase, model: session().model });
  const canChat = () =>
    canChatInScope({
      host: selectedHost(),
      project: selectedPath(),
      configuredProjects: allConfiguredProjectPaths(selectedHost()),
      persistedCascadeId: activePersistedCascade(),
      hasActiveCascade: Boolean(selectedCascade()),
    });
  const ready = () => canStartNewChat() && canChat();
  const canBrowse = () => isConfiguredProject() && (session().phase === "online" || !!session().filesReady);

  const activeStreamCount = createMemo(() => {
    let count = 0;
    for (const key of Object.keys(chats)) {
      if (chats[key]?.pending) count += 1;
    }
    return count;
  });

  const previewHistoryScopeKey = createMemo(() => {
    const host = selectedHost();
    return host ? `project::${makeProjectScopeKey(host, selectedPath())}` : "";
  });

  const previewBrainHistoryScopeKey = createMemo(() => {
    const host = selectedHost();
    const cid = selectedCascade();
    return host && cid ? `brain::${hostKey(host)}::${cid}` : "";
  });

  const activeChatAutoArtifacts = createMemo<PreviewEntry[]>(() => {
    const msgs = chat()?.messages ?? [];
    if (msgs.length === 0) return [];
    let acc: PreviewEntry[] = [];
    for (const msg of msgs) {
      const parts: string[] = [];
      if (msg.text) parts.push(msg.text);
      if (msg.segments?.length) {
        for (const seg of msg.segments) {
          if (seg.kind === "text" && seg.text) parts.push(seg.text);
        }
      }
      if (parts.length === 0) continue;
      const found = collectArtifactPathsFromText(parts.join("\n"));
      for (const p of found) {
        acc = upsertPreviewEntry(acc, p, 12, 0);
      }
    }
    return acc;
  });

  const activePreviewRecentItems = createMemo<PreviewEntry[]>(() => {
    const autoItems = activeChatAutoArtifacts();
    const projectScope = previewHistoryScopeKey();
    const brainScope = previewBrainHistoryScopeKey();
    const projectManual = projectScope ? (previewHistoryByScope[projectScope] ?? []) : [];
    const brainManual = brainScope ? (previewHistoryByScope[brainScope] ?? []) : [];
    const manualItems = [...projectManual, ...brainManual].sort((a, b) => a.updatedAt - b.updatedAt);
    if (manualItems.length === 0) return autoItems;
    let merged: PreviewEntry[] = [...autoItems];
    for (const entry of manualItems) {
      merged = upsertPreviewEntry(merged, entry.path, 12, entry.updatedAt);
    }
    return merged;
  });

  createEffect(
    on(
      () => selectedHost(),
      (nextHost, prevHost) => {
        if (prevHost !== undefined && nextHost !== prevHost) {
          setSidebarPreviewPath(null);
          setArtifactModalPath(null);
        }
      },
      { defer: true },
    ),
  );

  createEffect(
    on(
      () => selectedCascade(),
      (nextCid, prevCid) => {
        if (!prevCid || prevCid === nextCid || isTemporaryCascadeId(prevCid)) return;
        const cur = untrack(sidebarPreviewPath);
        if (cur && isBrainArtifactPath(cur)) {
          setSidebarPreviewPath(null);
        }
      },
      { defer: true },
    ),
  );

  const showLocalLsSetupCard = createMemo(() => {
    const host = current();
    if (!host || host.kind !== "local") return false;
    if (session().phase !== "offline") return false;
    if (session().conflict) return false;
    return needsLocalLsSetup(localLsStatus() ?? undefined);
  });

  createEffect(
    on(
      () => view(),
      (nextView, prevView) => {
        if (nextView === "workspace" && prevView && prevView !== "workspace") {
          const host = untrack(current);
          const status = untrack(localLsStatus);
          if (
            host?.kind === "local" &&
            untrack(() => session().phase) === "offline" &&
            needsLocalLsSetup(status ?? undefined)
          ) {
            void probeLocalLsStatus(host.alias);
          }
        }
      },
      { defer: true },
    ),
  );

  // Track workbenches whenever Files tab is opened on a configured project
  createEffect(() => {
    if (!panelOpen() || tab() !== "Files" || !isConfiguredProject()) return;
    const host = selectedHost();
    const project = selectedPath();
    setWorkbenches((items) =>
      items.some((item) => item.host === host && item.project === project) ? items : [...items, { host, project }],
    );
  });

  // Fetch slashCommands (`get_slash_commands`) when active host is online
  createEffect(() => {
    const host = selectedHost();
    const project = selectedPath();
    const online = session().phase === "online";
    if (!host || !online) return;
    const scopeKey = makeProjectScopeKey(host, project || "");
    if (untrack(() => Boolean(slashCommandsByScope[scopeKey])) || slashFetchInflight.has(scopeKey)) return;
    slashFetchInflight.add(scopeKey);
    void invoke<SlashCommandItem[]>("get_slash_commands", { host, project: project || null })
      .then((items) => {
        setSlashCommandsByScope(scopeKey, items);
      })
      .catch(() => {
        // Ignore transient slash command fetch errors
      })
      .finally(() => {
        slashFetchInflight.delete(scopeKey);
      });
  });

  // Poll lock-free Git status for active host + project
  async function refreshGitStatus(host: string, project: string) {
    if (!host || !project) return;
    const scopeKey = makeProjectScopeKey(host, project);
    try {
      const summary = await invoke<GitStatusSummary>("git_status", { host, project });
      setGitSummaryByProject(scopeKey, summary);
    } catch {
      setGitSummaryByProject(scopeKey, null);
    }
  }

  createEffect(() => {
    const host = selectedHost();
    const project = selectedPath();
    const browsable = canBrowse();
    if (!host || !project || !browsable) return;
    void refreshGitStatus(host, project);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshGitStatus(host, project);
      }
    }, 25_000);
    onCleanup(() => window.clearInterval(timer));
  });

  // Poll User Quota & LS Memory for active online host
  const quotaLastSyncedAt = new Map<string, number>();

  async function refreshHostQuota(host: string) {
    if (!host || sessions[hostKey(host)]?.phase !== "online") return;
    const key = hostKey(host);
    quotaLastSyncedAt.set(key, Date.now());
    try {
      const data = await invoke<UserQuotaSummary>("get_user_quota", { host });
      if (data?.email) {
        sharedQuotaTracker.recordAccount(host, data.email);
      }
      setQuotaByHost(key, data);
      quotaLastSyncedAt.set(key, Date.now());
    } catch {
      // Non-fatal quota poll error
    }
  }

  function ensureHostQuotaFresh(host: string) {
    if (!host || sessions[hostKey(host)]?.phase !== "online") return;
    const key = hostKey(host);
    const lastAt = quotaLastSyncedAt.get(key) ?? 0;
    const staleMs = quotaByHost[key] ? 45_000 : 10_000;
    if (Date.now() - lastAt >= staleMs) {
      void refreshHostQuota(host);
    }
  }

  async function refreshHostUsageDashboard(
    host: string,
    force = false,
  ): Promise<UsageDashboardData | null> {
    if (!host) return null;
    try {
      const data = await invoke<UsageDashboardData>("get_usage_dashboard", {
        host,
        forceRefresh: force,
      });
      setUsageDashboardByHost(hostKey(host), data);
      return data;
    } catch {
      return usageDashboardByHost[hostKey(host)] ?? null;
    }
  }

  createEffect(() => {
    const host = selectedHost();
    if (!host) return;
    void refreshHostUsageDashboard(host, false);
  });

  async function refreshHostLsMemory(host: string) {
    if (!host || sessions[hostKey(host)]?.phase !== "online") return;
    try {
      const info = await invoke<LsMemoryInfo>("get_ls_memory_usage", { host });
      setLsMemoryByHost(hostKey(host), info);
    } catch {
      // Non-fatal memory poll error
    }
  }

  createEffect(() => {
    const host = selectedHost();
    const online = session().phase === "online";
    if (!host || !online) return;
    void refreshHostQuota(host);
    void refreshHostLsMemory(host);
    const memTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshHostLsMemory(host);
      }
    }, 30_000);
    const quotaTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshHostQuota(host);
      }
    }, 180_000);
    onCleanup(() => {
      window.clearInterval(memTimer);
      window.clearInterval(quotaTimer);
    });
  });

  // Load persisted /btw threads when switching to an existing conversation
  createEffect(() => {
    const host = selectedHost();
    const project = selectedPath();
    const cascadeId = activePersistedCascade();
    if (!host || !cascadeId) return;
    const key = makeChatKey(host, project, cascadeId);
    const seq = ++btwLoadSeq;
    void invoke<BtwSideThread[]>("load_btw_threads", { cascadeId })
      .then((list) => {
        if (seq !== btwLoadSeq) return;
        if (list.length > 0 || !btwThreads[key]?.length) {
          setBtwThreads(key, rustBtwThreadsToManaged(list));
        }
      })
      .catch(() => {
        // Ignore when no side threads exist yet
      });
  });

  // Stall hint ticker while active chat is streaming
  createEffect(() => {
    const isPending = Boolean(chat()?.pending);
    if (!isPending) return;
    setStallNowMs(Date.now());
    const timer = window.setInterval(() => setStallNowMs(Date.now()), 10_000);
    onCleanup(() => window.clearInterval(timer));
  });

  // Persist app settings patch cleanly
  async function patchAppSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const optimistic = normalizeAppSettings({ ...settings(), ...patch });
    setSettings(optimistic);
    if (typeof patch.minimizeToTray === "boolean") {
      void localInvoke<boolean>("set_local_minimize_to_tray", {
        enabled: patch.minimizeToTray,
      }).catch(() => {});
    }
    try {
      const saved = await invoke<AppSettings>("save_app_settings", { settings: optimistic });
      const normalized = normalizeAppSettings({
        ...saved,
        ...(typeof patch.minimizeToTray === "boolean"
          ? { minimizeToTray: patch.minimizeToTray }
          : {}),
      });
      setSettings(normalized);
      return normalized;
    } catch (err) {
      showToast(zh.patchAppSettings(String(err)), "error");
      return optimistic;
    }
  }

  function promptHostKeyTrust(parsed: ParsedHostKeyError): Promise<boolean> {
    return new Promise((resolve) => {
      const item: HostKeyQueueItem = { parsed, resolve };
      if (!hostKeyModal()) {
        setHostKeyError("");
        setHostKeyModal(item);
      } else {
        hostKeyQueue.push(item);
      }
    });
  }

  function advanceHostKeyQueue() {
    setHostKeyError("");
    setHostKeyBusy(false);
    const next = hostKeyQueue.shift() ?? null;
    setHostKeyModal(next);
  }

  async function confirmHostKey() {
    const currentItem = hostKeyModal();
    if (!currentItem || hostKeyBusy()) return;
    setHostKeyBusy(true);
    setHostKeyError("");
    try {
      const { hostname, port, publicKey } = currentItem.parsed.prompt;
      await invoke("trust_ssh_host_key", { hostname, port, publicKey });
      currentItem.resolve(true);
      advanceHostKeyQueue();
    } catch (err) {
      setHostKeyError(zh.confirmHostKey(String(err)));
      setHostKeyBusy(false);
    }
  }

  function cancelHostKey() {
    const currentItem = hostKeyModal();
    if (!currentItem || hostKeyBusy()) return;
    currentItem.resolve(false);
    advanceHostKeyQueue();
  }

  async function submitSshAuthPrompt(requestId: string, answers: string[]) {
    if (sshAuthBusy()) return;
    setSshAuthBusy(true);
    setSshAuthError("");
    try {
      await invoke<boolean>("respond_ssh_auth_prompt", {
        requestId,
        answers,
        cancelled: false,
      });
      setSshAuthQueue((prev) => dismissSshAuthPromptById(prev, requestId));
    } catch (err) {
      setSshAuthError(sshAuthModalText.submitFailed(String(err)));
    } finally {
      setSshAuthBusy(false);
    }
  }

  async function cancelSshAuthPrompt(requestId: string) {
    if (sshAuthBusy()) return;
    setSshAuthBusy(true);
    setSshAuthError("");
    try {
      await invoke<boolean>("respond_ssh_auth_prompt", {
        requestId,
        cancelled: true,
      });
    } catch {
      // Backend may have already timed out or closed this prompt; dismiss locally either way.
    } finally {
      setSshAuthQueue((prev) => dismissSshAuthPromptById(prev, requestId));
      setSshAuthBusy(false);
    }
  }

  async function runWithHostKeyRetry<T>(action: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await action();
      } catch (err) {
        const parsed = parseHostKeyError(err);
        if (!parsed) throw err;
        const trusted = await promptHostKeyTrust(parsed);
        if (!trusted) {
          throw new Error(zh.runWithHostKeyRetry);
        }
      }
    }
    return await action();
  }

  function openAddSshModal() {
    setEditingHost(null);
    setSshModalOpen(true);
  }

  function openEditSshModal(host: Host) {
    setEditingHost(host);
    setSshModalOpen(true);
  }

  function openSettings(lsTarget = "", tab?: SettingsTab) {
    setExtensionsFocus(null);
    setSettingsLsTarget(lsTarget);
    setSettingsInitialTab(tab);
    setView("settings");
  }

  function openCustomizationInSettings(pluginId: string, host?: string) {
    const cleanId = pluginId.trim();
    if (!cleanId) return;
    const targetHost = (host ?? selectedHost()).trim();
    openSettings("", "extensions");
    setExtensionsFocus({
      subTab: "plugins",
      pluginId: cleanId,
      host: targetHost || undefined,
      nonce: ++extensionsFocusNonce,
    });
  }

  function openOverview(opts?: {
    subTab?: OverviewSubTab;
    eventFilter?: OverviewEventFilter;
    modelsMode?: OverviewModelsMode;
  }) {
    setOverviewInit(opts ?? {});
    setView("overview");
  }

  function shortcutCombo(id: (typeof SHORTCUT_DEFINITIONS)[number]["id"]): string {
    return (
      settings().customKeybindings?.[id] ||
      SHORTCUT_DEFINITIONS.find((d) => d.id === id)?.defaultCombo ||
      ""
    );
  }

  function setBrowserWideExpanded(next: boolean) {
    if (next === browserExpanded()) return;
    if (next) {
      railOpenBeforeBrowserExpand = railOpen();
      if (railOpen()) setRailOpen(false);
      setBrowserExpanded(true);
    } else {
      setBrowserExpanded(false);
      if (railOpenBeforeBrowserExpand !== null) {
        setRailOpen(railOpenBeforeBrowserExpand);
        railOpenBeforeBrowserExpand = null;
      }
    }
  }

  function noteManualBrowserPanelChange(nextTab: WorkbenchTab, nextPanelOpen: boolean) {
    userDismissedBrowserRevealSession = recordUserDismissedBrowserPanel({
      currentSessionKey: chatKey(),
      wasBrowserVisible: panelOpen() && tab() === "Browser",
      nextTab,
      nextPanelOpen,
      prevDismissedSessionKey: userDismissedBrowserRevealSession,
    });
  }

  function selectPanel(name: WorkbenchTab, options?: { auto?: boolean }) {
    const normalized = normalizeWorkbenchTab(name, workspaceMode());
    if (!options?.auto) {
      noteManualBrowserPanelChange(normalized, true);
    }
    if (normalized !== "Browser" && browserExpanded()) {
      setBrowserWideExpanded(false);
    }
    setTab(normalized);
    setInspector(true);
  }

  function openGitPanel(sub?: GitSubTab, manual = false) {
    if (sub) {
      setGitSubTab(sub);
      if (manual) gitSubTabManuallyChosen = true;
    } else if (!gitSubTabManuallyChosen) {
      setGitSubTab(resolveDefaultGitSubTab(effectiveDiffItems().length, activeGitDirtyCount()));
    }
    selectPanel("Git");
  }

  function returnToGitRepoFromPreview() {
    setGitDiffPreview(null);
    setSelectedDiffPath(undefined);
    setGitSubTab("repo");
    gitSubTabManuallyChosen = true;
  }

  function openFilesSearch() {
    if (view() !== "workspace") setView("workspace");
    if (isConfiguredProject()) {
      const host = selectedHost();
      const project = selectedPath();
      setWorkbenches((items) =>
        items.some((item) => item.host === host && item.project === project) ? items : [...items, { host, project }],
      );
    }
    selectPanel("Files");
    setFileSidebarModeReq({ mode: "search", nonce: ++fileSidebarModeNonce });
  }

  function openInPreviewPane(rawPath: string) {
    const normalized = normalizePreviewPath(rawPath);
    if (!normalized) return;
    const scope = isBrainArtifactPath(normalized)
      ? previewBrainHistoryScopeKey()
      : previewHistoryScopeKey();
    if (scope) {
      setPreviewHistoryByScope(scope, (prev) => upsertPreviewEntry(prev ?? [], normalized, 12));
    }
    setSidebarPreviewPath(normalized);
    setView("workspace");
    selectPanel("Preview");
  }

  function switchWorkspaceMode(next: "agent" | "ide") {
    setWorkspaceMode(next);
    writeStorage(STORAGE_WORKSPACE_MODE, next);
    if (next === "ide" && tab() === "Usage") {
      setTab("Files");
    }
  }

  function resizeRail(delta: number) {
    setRailWidth((prev) => {
      const next = clampNumber(prev + delta, 196, 360);
      writeStorage(STORAGE_RAIL_WIDTH, String(next));
      return next;
    });
  }

  function resetRail() {
    setRailWidth(DEFAULT_RAIL_WIDTH);
    shellRef?.style.setProperty("--rail-width", `${DEFAULT_RAIL_WIDTH}px`);
    writeStorage(STORAGE_RAIL_WIDTH, String(DEFAULT_RAIL_WIDTH));
  }

  function resizeWorkspaceSplit(delta: number) {
    const mode = workspaceMode();
    const activeTab = tab();
    const bounds = resolveInspectorWidthBounds({
      mode,
      activeTab,
      workspaceWidth: workspaceRef?.clientWidth,
      expanded: browserExpanded(),
    });
    if (mode === "ide") {
      setIdeChatWidth((prev) => {
        const next = clampNumber(prev - delta, bounds.min, bounds.max);
        writeStorage(STORAGE_IDE_CHAT_WIDTH, String(next));
        return next;
      });
    } else if (activeTab === "Browser") {
      setBrowserInspectorWidth((prev) => {
        const next = clampNumber(prev - delta, bounds.min, bounds.max);
        writeStorage(STORAGE_BROWSER_INSPECTOR_WIDTH, String(next));
        return next;
      });
    } else {
      setInspectorWidth((prev) => {
        const next = clampNumber(prev - delta, bounds.min, bounds.max);
        writeStorage(STORAGE_INSPECTOR_WIDTH, String(next));
        return next;
      });
    }
  }

  function resetWorkspaceSplit() {
    if (workspaceMode() === "ide") {
      setIdeChatWidth(DEFAULT_IDE_CHAT_WIDTH);
      workspaceRef?.style.setProperty("--ide-chat-width", `${DEFAULT_IDE_CHAT_WIDTH}px`);
      writeStorage(STORAGE_IDE_CHAT_WIDTH, String(DEFAULT_IDE_CHAT_WIDTH));
    } else if (tab() === "Browser") {
      setBrowserInspectorWidth(DEFAULT_BROWSER_INSPECTOR_WIDTH);
      workspaceRef?.style.setProperty("--inspector-width", `${DEFAULT_BROWSER_INSPECTOR_WIDTH}px`);
      writeStorage(STORAGE_BROWSER_INSPECTOR_WIDTH, String(DEFAULT_BROWSER_INSPECTOR_WIDTH));
    } else {
      setInspectorWidth(DEFAULT_INSPECTOR_WIDTH);
      workspaceRef?.style.setProperty("--inspector-width", `${DEFAULT_INSPECTOR_WIDTH}px`);
      writeStorage(STORAGE_INSPECTOR_WIDTH, String(DEFAULT_INSPECTOR_WIDTH));
    }
  }

  function groupedConversationsForHost(host: string) {
    return groupConversationsByWorkspace(hostWorkspaces(host), hostHistory(host).items);
  }

  function unmappedConversations(host: string): ConversationSummary[] {
    return groupedConversationsForHost(host).unmapped;
  }

  function archivedConversationsForHost(host: string): ConversationSummary[] {
    return hostHistory(host).items.filter((item) => item.archived);
  }

  function sidebarProjectsForHost(host: string): SidebarProjectItem[] {
    const hostInfo = hosts().find((h) => h.alias === host);
    const { byWorkspaceId } = groupedConversationsForHost(host);
    const items: SidebarProjectItem[] = [];
    for (const ws of hostWorkspaces(host)) {
      const displayName = workspaceDisplayName(host, ws);
      const rawConvs = byWorkspaceId.get(ws.id) ?? [];
      const hostOrWorkspaceMatched =
        matches(hostInfo?.label ?? host) ||
        matches(host) ||
        matches(displayName) ||
        ws.paths.some((p) => matches(p));
      const convs = hostOrWorkspaceMatched
        ? rawConvs
        : rawConvs.filter((item) => matches(item.title));
      const visible = hostOrWorkspaceMatched || convs.length > 0;
      if (!visible) continue;
      items.push({
        id: ws.id,
        path: ws.primaryPath,
        paths: ws.paths,
        alias: displayName,
        pinned: isProjectPinned(host, ws.primaryPath, ws.id),
        conversations: convs,
      });
    }
    return items;
  }

  function conversationStatusesForHost(host: string): Record<string, ConversationStatusBadge> {
    const map: Record<string, ConversationStatusBadge> = {};
    const hostOnline = sessions[hostKey(host)]?.phase === "online";
    const unread = unreadMap();
    const summaryById = new Map<string, ConversationSummary>();

    for (const conv of hostHistory(host).items) {
      summaryById.set(conv.cascadeId, conv);
      if (hostOnline && conv.status === "waiting") {
        map[conv.cascadeId] = "awaitingApproval";
      } else if (hostOnline && conv.status === "running") {
        map[conv.cascadeId] = "running";
      } else if (hostOnline && conv.status === "background") {
        map[conv.cascadeId] = "background";
      } else if (hostOnline && conv.status === "standby") {
        map[conv.cascadeId] = "standby";
      }
      if (
        unread[makeUnreadKey(host, conv.cascadeId)] &&
        map[conv.cascadeId] !== "awaitingApproval" &&
        map[conv.cascadeId] !== "running" &&
        map[conv.cascadeId] !== "background"
      ) {
        map[conv.cascadeId] = "unread";
      }
    }

    const activeHost = selectedHost();
    const activeCid = activePersistedCascade();

    for (const key of Object.keys(chats)) {
      let parsed: [string, string, string];
      try {
        parsed = JSON.parse(key) as [string, string, string];
      } catch {
        continue;
      }
      if (parsed[0] !== host) continue;
      const c = chats[key];
      const cid = c?.cascadeId || persistedCascadeId(parsed[2]);
      if (!cid || !c || c.loading) continue;
      const isSubscribedActive = host === activeHost && cid === activeCid;
      const hasRunningBgTask = (c.messages ?? []).some((m) =>
        (m.segments ?? []).some((seg) => seg.kind === "task" && seg.status === "running"),
      );
      const summary = summaryById.get(cid);
      const summaryHasBg =
        hostOnline && (summary?.status === "background" || summary?.swarm?.state === "working");
      const summaryHasStandby =
        hostOnline && (summary?.status === "standby" || summary?.swarm?.state === "standby");
      if ((c.approvals?.length ?? 0) > 0) {
        map[cid] = "awaitingApproval";
      } else if (isSubscribedActive) {
        if (c.pending) {
          map[cid] = "running";
        } else if (hasRunningBgTask || summaryHasBg) {
          map[cid] = "background";
        } else if (summaryHasStandby) {
          map[cid] = "standby";
        } else {
          if (map[cid] === "running" || map[cid] === "background" || map[cid] === "standby") {
            delete map[cid];
          }
          if (c.error && map[cid] !== "awaitingApproval") {
            map[cid] = "error";
          }
        }
      } else if (hasRunningBgTask && map[cid] !== "running" && map[cid] !== "awaitingApproval") {
        map[cid] = "background";
      } else if (c.error && !map[cid]) {
        map[cid] = "error";
      }
    }

    if (
      windowFocused() &&
      typeof document !== "undefined" &&
      !document.hidden &&
      view() === "workspace" &&
      host === activeHost
    ) {
      if (activeCid && map[activeCid] === "unread") {
        delete map[activeCid];
      }
    }
    return map;
  }

  function conversationStatusTooltipsForHost(host: string): Record<string, string> {
    const map: Record<string, string> = {};
    if (sessions[hostKey(host)]?.phase !== "online") return map;
    for (const key of Object.keys(chats)) {
      let parsed: [string, string, string];
      try {
        parsed = JSON.parse(key) as [string, string, string];
      } catch {
        continue;
      }
      if (parsed[0] !== host) continue;
      const c = chats[key];
      const cid = c?.cascadeId || persistedCascadeId(parsed[2]);
      if (!cid || !c || c.loading) continue;
      const summary = summarizeSessionBackgroundTasks(c.messages);
      const tip = formatRunningBackgroundTasksTooltip(summary.runningTasks);
      if (tip) map[cid] = tip;
    }
    return map;
  }

  function openBackgroundTaskInTerminal(taskId?: string) {
    setTerminalTaskReq({ taskId: taskId ?? null, nonce: ++terminalTaskReqNonce });
    selectPanel("Terminal");
  }

  function unreadCascadeSetForHost(host: string): Set<string> {
    const result = new Set<string>();
    const unread = unreadMap();
    for (const entry of Object.values(unread)) {
      if (entry.host === host) result.add(entry.cascadeId);
    }
    return result;
  }

  function awaitingApprovalSetForHost(host: string): Set<string> {
    const result = new Set<string>();
    for (const key of Object.keys(chats)) {
      let parsed: [string, string, string];
      try {
        parsed = JSON.parse(key) as [string, string, string];
      } catch {
        continue;
      }
      if (parsed[0] !== host) continue;
      const c = chats[key];
      const cid = c?.cascadeId || persistedCascadeId(parsed[2]);
      if (cid && (c?.approvals?.length ?? 0) > 0) {
        result.add(cid);
      }
    }
    return result;
  }

  function clearUnread(host: string, cascadeId: string) {
    if (!host || !cascadeId) return;
    const key = makeUnreadKey(host, cascadeId);
    setUnreadMap((prev) => {
      if (!Object.hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  // Priority Bell notification items across all hosts
  const priorityItems = createMemo<PriorityNotificationItem[]>(() => {
    const hostLabels = new Map(hosts().map((h) => [h.alias, h.label]));
    const byId = new Map<string, PriorityNotificationItem>();
    const rankOf = (st: PriorityNotificationItem["status"]) =>
      st === "awaitingApproval" ? 0 : st === "running" ? 1 : st === "finishedUnread" ? 2 : 3;

    const upsert = (item: PriorityNotificationItem) => {
      const k = makeUnreadKey(item.hostAlias, item.cascadeId);
      const existing = byId.get(k);
      if (
        !existing ||
        rankOf(item.status) < rankOf(existing.status) ||
        (rankOf(item.status) === rankOf(existing.status) && item.summary && !existing.summary)
      ) {
        byId.set(k, item);
      }
    };

    for (const entry of Object.values(unreadMap())) {
      upsert({
        cascadeId: entry.cascadeId,
        hostAlias: entry.host,
        hostLabel: hostLabels.get(entry.host) ?? entry.host,
        projectPath: entry.projectPath,
        projectName: entry.projectPath ? projectAliasFor(entry.host, entry.projectPath) || basename(entry.projectPath) : "",
        title: entry.title || t.sidebar.untitledConversation,
        status: "finishedUnread",
        summary: entry.summary,
        updatedAt: entry.updatedAt,
      });
    }

    for (const host of hosts()) {
      if (sessions[hostKey(host.alias)]?.phase !== "online") continue;
      for (const conv of hostHistory(host.alias).items) {
        if (conv.archived || (conv.status !== "running" && conv.status !== "waiting")) continue;
        const p = conv.workspacePaths[0] ?? "";
        upsert({
          cascadeId: conv.cascadeId,
          hostAlias: host.alias,
          hostLabel: host.label,
          projectPath: p,
          projectName: p ? projectAliasFor(host.alias, p) || basename(p) : "",
          title: conv.title || t.sidebar.untitledConversation,
          status: conv.status === "waiting" ? "awaitingApproval" : "running",
          updatedAt: conv.updatedAt ?? conv.createdAt,
        });
      }
    }

    for (const key of Object.keys(chats)) {
      let parsed: [string, string, string];
      try {
        parsed = JSON.parse(key) as [string, string, string];
      } catch {
        continue;
      }
      const [host, projectPath, rawCid] = parsed;
      const c = chats[key];
      if (!c) continue;
      const cid = c.cascadeId || persistedCascadeId(rawCid);
      if (!cid) continue;
      const conv = hostHistory(host).items.find((it) => it.cascadeId === cid);
      const title = conv?.title || t.sidebar.untitledConversation;
      const projectName = projectPath ? projectAliasFor(host, projectPath) || basename(projectPath) : "";
      if ((c.approvals?.length ?? 0) > 0) {
        upsert({
          cascadeId: cid,
          hostAlias: host,
          hostLabel: hostLabels.get(host) ?? host,
          projectPath,
          projectName,
          title,
          status: "awaitingApproval",
          summary: zh.priorityItemsSummary(c.approvals!.length),
          updatedAt: conv?.updatedAt ?? new Date().toISOString(),
        });
      } else if (c.pending) {
        const lastAct = c.liveActivities?.[c.liveActivities.length - 1];
        upsert({
          cascadeId: cid,
          hostAlias: host,
          hostLabel: hostLabels.get(host) ?? host,
          projectPath,
          projectName,
          title,
          status: "running",
          summary: lastAct?.label || zh.priorityItems,
          updatedAt: conv?.updatedAt ?? new Date().toISOString(),
        });
      }
    }

    return Array.from(byId.values());
  });

  const attentionCounts = createMemo(() => {
    let awaitingCount = 0;
    let unreadCount = 0;
    let runningCount = 0;
    for (const item of priorityItems()) {
      if (item.status === "awaitingApproval") awaitingCount += 1;
      else if (item.status === "finishedUnread") unreadCount += 1;
      else if (item.status === "running") runningCount += 1;
    }
    return { awaitingCount, unreadCount, runningCount };
  });

  let lastSyncedBadgeCount: number | null = null;
  let lastSyncedTrayKey = "";
  createEffect(() => {
    const { awaitingCount, unreadCount, runningCount } = attentionCounts();
    const dockBadgeEnabled = normalizeNotificationSettings(settings()).notificationDockBadge;
    const badgeCount = dockBadgeEnabled ? awaitingCount + unreadCount : 0;
    if (badgeCount !== lastSyncedBadgeCount) {
      lastSyncedBadgeCount = badgeCount;
      void setAppBadgeCount(badgeCount);
    }
    const trayKey = `${awaitingCount}:${unreadCount}:${runningCount}`;
    if (trayKey !== lastSyncedTrayKey) {
      lastSyncedTrayKey = trayKey;
      void updateTrayAttention({ awaitingCount, unreadCount, runningCount });
    }
  });

  // Searchable cached conversations across all hosts for GlobalSearchModal
  const allSearchableConversations = createMemo<SearchableConversationItem[]>(() => {
    const out: SearchableConversationItem[] = [];
    for (const host of hosts()) {
      for (const conv of hostHistory(host.alias).items) {
        const p = conv.workspacePaths[0] ?? "";
        out.push({
          cascadeId: conv.cascadeId,
          hostAlias: host.alias,
          hostLabel: host.label,
          projectPath: p,
          projectName: p ? projectAliasFor(host.alias, p) || basename(p) : "",
          title: conv.title || t.sidebar.untitledConversation,
          updatedAt: conv.updatedAt ?? conv.createdAt,
          archived: conv.archived,
        });
      }
    }
    return out;
  });

  async function runGlobalConversationSearch(
    searchQuery: string,
    signal: AbortSignal,
  ): Promise<GlobalSearchResponse> {
    const trimmed = searchQuery.trim();
    if (!trimmed) return { items: [] };
    const list = hosts();
    const active = selectedHost();
    const orderedHosts = [...list].sort((a, b) => (a.alias === active ? -1 : b.alias === active ? 1 : 0));
    const results: GlobalSearchResultItem[] = [];
    const seen = new Set<string>();
    let incomplete = false;

    function add(conv: ConversationSummary, host: Host, hit?: ConversationBodyHit) {
      const key = makeUnreadKey(host.alias, conv.cascadeId);
      if (seen.has(key)) return;
      const p = conv.workspacePaths[0] ?? "";
      const result: GlobalSearchResultItem = {
        id: `remote:${key}`, cascadeId: conv.cascadeId, hostAlias: host.alias, hostLabel: host.label,
        projectPath: p, projectName: p ? projectAliasFor(host.alias, p) || basename(p) : "",
        title: conv.title || t.sidebar.untitledConversation,
        snippet: hit?.snippet || p || undefined, bodyHit: hit,
        updatedAt: conv.updatedAt ?? conv.createdAt, source: "remote",
      };
      seen.add(key);
      results.push(result);
    }

    await Promise.all(
      orderedHosts.map(async (host) => {
        if (signal.aborted) return;
        const args = { host: host.alias, query: trimmed };
        const online = sessions[hostKey(host.alias)]?.phase === "online";
        const [titles, bodies] = await Promise.all([
          invoke<ConversationSummary[]>("search_conversations", args).catch(() => []),
          online
            ? invoke<{ hits: { conversation: ConversationSummary; messageId: string; snippet: string }[]; unavailableCount: number; refreshing: boolean }>("search_conversation_bodies", args).catch(() => undefined)
            : undefined,
        ]);
        if (signal.aborted) return;
        if ((!bodies && (online || hostHistory(host.alias).items.length > 0)) || bodies?.unavailableCount || bodies?.refreshing) incomplete = true;
        for (const { conversation, messageId, snippet } of bodies?.hits ?? []) {
          add(conversation, host, { messageId, snippet, query: trimmed });
        }
        const lower = trimmed.toLowerCase();
        for (const summary of titles) {
          if ([summary.title, ...summary.workspacePaths].some((value) => value.toLowerCase().includes(lower))) add(summary, host);
        }
      }),
    );

    return {
      items: results.sort((a, b) => Number(!!b.bodyHit) - Number(!!a.bodyHit)),
      warning: incomplete ? zh.globalBodyIndexIncomplete : undefined,
    };
  }

  function openSearchResult(result: GlobalSearchResultItem) {
    const existing = hostHistory(result.hostAlias).items.find((it) => it.cascadeId === result.cascadeId);
    const conv: ConversationSummary = existing ?? {
      cascadeId: result.cascadeId,
      title: result.title || t.sidebar.untitledConversation,
      stepCount: 0,
      status: "idle",
      updatedAt: result.updatedAt ?? null,
      workspaceUris: [],
      workspacePaths: result.projectPath ? [result.projectPath] : [],
      archived: false,
      pinned: false,
    };
    batch(() => {
      clearGlobalSearchHit();
      setChatFindOpen(false);
      void resumeConversation(result.hostAlias, result.projectPath || conv.workspacePaths[0] || "", conv);
      if (result.bodyHit) {
        setPendingGlobalHit({ key: readingKeyFor(result.hostAlias, "", result.cascadeId), hit: result.bodyHit });
      }
    });
  }

  async function refresh() {
    setImportError("");
    try {
      const result = await invoke<Sidebar>("sidebar");
      for (const alias of result.invalidated) {
        finishDisconnect(alias);
        if (selectedHost() === alias) setCallback("");
      }
      setHosts(result.hosts);
      setProjects(result.projects);
      const nextWorkspaces: Record<string, Workspace[]> = {};
      if (result.workspaces) {
        for (const [alias, list] of Object.entries(result.workspaces)) {
          nextWorkspaces[alias] = list;
        }
      } else {
        for (const [alias, paths] of Object.entries(result.projects)) {
          nextWorkspaces[alias] = workspacesFromLegacyProjects(paths);
        }
      }
      setWorkspacesByHost(nextWorkspaces);
      if (result.settings) {
        const rawVersion =
          typeof result.settings.keybindingsVersion === "number"
            ? result.settings.keybindingsVersion
            : 0;
        const normalized = normalizeAppSettings(result.settings);
        if (isRemoteWorkspaceConnected()) {
          const localMinimize = await localInvoke<boolean>("get_local_minimize_to_tray").catch(
            () => normalized.minimizeToTray,
          );
          normalized.minimizeToTray = localMinimize;
        }
        setSettings(normalized);
        if (
          rawVersion < CURRENT_KEYBINDINGS_VERSION &&
          Object.keys(result.settings.customKeybindings ?? {}).length > 0
        ) {
          void invoke<AppSettings>("save_app_settings", { settings: normalized })
            .then((saved) => setSettings(normalizeAppSettings(saved)))
            .catch(() => {});
        }
      }
      if (result.conversations) {
        for (const host of result.hosts) {
          const cached = result.conversations[host.alias];
          if (
            cached?.length &&
            sessions[hostKey(host.alias)]?.phase !== "online" &&
            !hostHistory(host.alias).items.length
          ) {
            setHistory(hostKey(host.alias), { items: cached, loading: false, error: undefined });
          }
        }
      }

      const defaultAlias = result.settings?.defaultTarget ?? "local";
      const defaultHost = result.hosts.find((host) => host.alias === defaultAlias);
      const firstWorkspaceFor = (alias: string) => nextWorkspaces[alias]?.[0];

      let willAutoConnectLocal = false;
      if (!didAutoConnect) {
        didAutoConnect = true;
        if (result.settings?.autoConnect && defaultHost) {
          willAutoConnectLocal = defaultHost.kind === "local";
          const first = firstWorkspaceFor(defaultHost.alias);
          open(defaultHost.alias, first?.primaryPath ?? result.projects[defaultHost.alias]?.[0] ?? "", "", first?.id ?? "");
          void connect(defaultHost.alias);
        } else if (!result.hosts.some((host) => host.alias === selectedHost())) {
          const alias = defaultHost?.alias ?? result.hosts[0]?.alias ?? "";
          const first = firstWorkspaceFor(alias);
          open(alias, first?.primaryPath ?? result.projects[alias]?.[0] ?? "", "", first?.id ?? "");
        }
      } else if (!result.hosts.some((host) => host.alias === selectedHost())) {
        const alias = defaultHost?.alias ?? result.hosts[0]?.alias ?? "";
        const first = firstWorkspaceFor(alias);
        open(alias, first?.primaryPath ?? result.projects[alias]?.[0] ?? "", "", first?.id ?? "");
      }

      if (!willAutoConnectLocal) {
        const localHost = result.hosts.find((host) => host.kind === "local");
        if (localHost && sessions[hostKey(localHost.alias)]?.phase === "offline") {
          void probeLocalLsStatus(localHost.alias);
        }
      }

      for (const host of result.hosts) {
        if (sessions[hostKey(host.alias)]?.phase === "online") {
          void loadHistory(host.alias, epochs.get(host.alias));
        }
      }
    } catch (error) {
      setImportError(String(error));
    }
  }

  let startupBootstrapped = false;
  let envSwitchingActive = false;

  async function finishBootstrapIntoWorkspace() {
    if (startupBootstrapped) return;
    startupBootstrapped = true;
    await refresh();
    await restoreStoredDrafts();
  }

  async function syncLocalRemoteStatus(): Promise<RemoteWorkspaceStatus | null> {
    const st = await refreshRemoteWorkspaceSession();
    if (st) {
      setRemoteStatus(st);
      setRemoteHostClients(st.connectedClients ?? []);
    }
    return st;
  }

  async function handleDisconnectRemoteClient(clientId?: string) {
    if (disconnectingClientId()) return;
    setDisconnectingClientId(clientId ?? "__all__");
    try {
      const st = await localInvoke<RemoteWorkspaceStatus>(
        "remote_workspace_disconnect_client",
        { clientId: clientId ?? null },
      );
      setRemoteStatus(st);
      setRemoteHostClients(st?.connectedClients ?? []);
    } catch (err) {
      showToast(environmentSwitcherText.inboundDisconnectFailedToast(String(err)), "error");
    } finally {
      setDisconnectingClientId(null);
    }
  }

  async function handleRemoteConnectionChanged(connected: boolean) {
    startupBootstrapped = true;
    try {
      await invoke("unsubscribe_conversation", { subscriptionId: null }).catch(() => {});
    } catch {
      // ignore if previous transport already closed
    }
    for (const h of hosts()) {
      finishDisconnect(h.alias);
    }
    setLocalLsStatus(null);
    setLocalLsProbeError(null);
    await refresh();
    await restoreStoredDrafts();
    if (connected) {
      const snap = await invoke<{
        activeHost?: string;
        activeProject?: string;
        activeCascadeId?: string | null;
      } | null>("remote_workspace_get_handoff_snapshot").catch(() => null);
      if (snap?.activeHost && hosts().some((h) => h.alias === snap.activeHost)) {
        openInWorkspace(snap.activeHost, snap.activeProject || projectPaths(snap.activeHost)[0] || "");
      }
      const sess = remoteSession();
      showToast(`已连接到远程 AntiCode：${sess?.hostName ?? "远端宿主机"}`, "success");
    } else {
      showToast("已断开远程连接，切回本机工作区。", "info");
    }
  }

  async function switchToLocalEnvironment() {
    if (envSwitchingActive) return;
    const wasConnected = isRemoteWorkspaceConnected();
    const wasStartup = envModalMode() === "startup";
    envSwitchingActive = true;
    setEnvSwitchingId("local");
    setEnvSwitchError(null);
    try {
      if (wasConnected) {
        const disconnected = await localInvoke<RemoteWorkspaceStatus>("remote_workspace_disconnect");
        setRemoteStatus(disconnected);
        setRemoteHostClients(disconnected.connectedClients ?? []);
        setRemoteWorkspaceSession(disconnected.clientSession ?? null);
      }
      const updated = await localInvoke<RemoteWorkspaceStatus>(
        "remote_workspace_update_startup_prefs",
        { startupMode: null, lastTarget: "local" },
      ).catch(() => null);
      if (updated) {
        setRemoteStatus(updated);
        setRemoteHostClients(updated.connectedClients ?? []);
        setRemoteWorkspaceSession(updated.clientSession ?? null);
      }
      setEnvModalMode(null);
      if (wasConnected) {
        await handleRemoteConnectionChanged(false);
      } else if (wasStartup || !startupBootstrapped) {
        await finishBootstrapIntoWorkspace();
      }
    } catch (err) {
      const msg = String(err);
      setEnvSwitchError(msg);
      showToast(msg, "error");
    } finally {
      setEnvSwitchingId(null);
      envSwitchingActive = false;
    }
  }

  async function switchToRemoteProfile(profile: SavedRemoteProfileView) {
    if (envSwitchingActive) return;
    const wasConnected = isRemoteWorkspaceConnected();
    envSwitchingActive = true;
    setEnvSwitchingId(profile.id);
    setEnvSwitchError(null);
    try {
      const st = await localInvoke<RemoteWorkspaceStatus>("remote_workspace_connect", {
        input: { profileId: profile.id },
      });
      setRemoteStatus(st);
      setRemoteHostClients(st.connectedClients ?? []);
      setRemoteWorkspaceSession(st.clientSession ?? null);
      setEnvModalMode(null);
      await handleRemoteConnectionChanged(true);
    } catch (err) {
      const latest = await syncLocalRemoteStatus();
      const msg = String(err);
      setEnvSwitchError(msg);
      showToast(msg, "error");
      if (wasConnected && !latest?.clientSession?.connected) {
        await handleRemoteConnectionChanged(false);
      }
    } finally {
      setEnvSwitchingId(null);
      envSwitchingActive = false;
    }
  }

  async function updateRemoteStartupMode(mode: RemoteStartupMode) {
    try {
      const st = await localInvoke<RemoteWorkspaceStatus>(
        "remote_workspace_update_startup_prefs",
        { startupMode: mode, lastTarget: null },
      );
      setRemoteStatus(st);
    } catch (err) {
      showToast(String(err), "error");
    }
  }

  function openManageRemoteFromSwitcher() {
    const wasStartup = envModalMode() === "startup";
    setEnvModalMode(null);
    setEnvSwitchError(null);
    openSettings("", "remote_workspace");
    if (wasStartup && !startupBootstrapped) {
      void finishBootstrapIntoWorkspace();
    }
  }

  let handoffSaveTimer: number | undefined;
  createEffect(() => {
    const activeHost = selectedHost();
    const activeProject = selectedPath();
    const activeCascadeId = selectedCascade() || null;
    if (!activeHost) return;
    window.clearTimeout(handoffSaveTimer);
    handoffSaveTimer = window.setTimeout(() => {
      void invoke("remote_workspace_save_handoff_snapshot", {
        snapshot: {
          activeHost,
          activeProject,
          activeCascadeId,
          openFiles: [],
          activeFile: null,
          updatedAtMs: Date.now(),
        },
      }).catch(() => {});
    }, 1500);
  });
  onCleanup(() => window.clearTimeout(handoffSaveTimer));

  onMount(() => {
    let wasRemoteConnected = false;
    let prevInboundClientCount = 0;
    let unlistenRemoteStatus: UnlistenFn | null = null;
    let unlistenOpenEnvSwitcher: UnlistenFn | null = null;
    let unlistenSwitchLocalEnv: UnlistenFn | null = null;
    let unlistenSshAuthPrompt: UnlistenFn | null = null;
    let unlistenSshAuthClosed: UnlistenFn | null = null;
    let mountDisposed = false;

    void syncLocalRemoteStatus()
      .then((st) => {
        wasRemoteConnected = Boolean(st?.clientSession?.connected);
        prevInboundClientCount = st?.connectedClients?.length ?? 0;
        const decision = resolveRemoteStartupAction(st);
        if (decision.kind === "ask") {
          setEnvSwitchError(null);
          setEnvModalMode("startup");
        } else if (decision.kind === "autoConnect") {
          setEnvSwitchError(null);
          setEnvModalMode("startup");
          void switchToRemoteProfile(decision.profile);
        } else {
          void finishBootstrapIntoWorkspace();
        }
      })
      .catch(() => {
        void finishBootstrapIntoWorkspace();
      });

    void listen("remote-workspace-status-changed", () => {
      void syncLocalRemoteStatus().then((st) => {
        const nowConnected = Boolean(st?.clientSession?.connected);
        const nextClients = st?.connectedClients ?? [];
        const nextInboundCount = nextClients.length;
        if (!nowConnected) {
          if (prevInboundClientCount === 0 && nextInboundCount > 0) {
            const deviceName = nextClients[0]?.name || nextClients[0]?.remoteIp || "远程设备";
            showToast(environmentSwitcherText.inboundConnectedToast(deviceName), "info");
          } else if (prevInboundClientCount > 0 && nextInboundCount === 0) {
            showToast(environmentSwitcherText.inboundAllDisconnectedToast, "info");
          }
        }
        prevInboundClientCount = nextInboundCount;
        if (!envSwitchingActive && wasRemoteConnected && !nowConnected) {
          wasRemoteConnected = false;
          void handleRemoteConnectionChanged(false);
        } else {
          wasRemoteConnected = nowConnected;
        }
      });
    }).then((fn) => {
      unlistenRemoteStatus = fn;
    });

    void listen("app:open-env-switcher", () => {
      setEnvSwitchError(null);
      void syncLocalRemoteStatus();
      setEnvModalMode((prev) => (prev === "startup" ? "startup" : "switch"));
    }).then((fn) => {
      unlistenOpenEnvSwitcher = fn;
    });

    void listen("app:switch-to-local-env", () => {
      if (isRemoteWorkspaceConnected()) {
        void switchToLocalEnvironment();
      }
    }).then((fn) => {
      unlistenSwitchLocalEnv = fn;
    });

    void listen(SSH_AUTH_PROMPT_EVENT, (event) => {
      const parsed = parseSshAuthPromptEvent(event.payload);
      if (!parsed) return;
      setSshAuthError("");
      setSshAuthQueue((prev) => enqueueSshAuthPrompt(prev, parsed));
    }).then((fn) => {
      if (mountDisposed) fn();
      else unlistenSshAuthPrompt = fn;
    });

    void listen(SSH_AUTH_PROMPT_CLOSED_EVENT, (event) => {
      const parsed = parseSshAuthPromptClosedEvent(event.payload);
      if (!parsed) return;
      setSshAuthQueue((prev) => {
        if (prev.current?.requestId === parsed.requestId) {
          setSshAuthError("");
        }
        return dismissSshAuthPromptById(prev, parsed.requestId);
      });
    }).then((fn) => {
      if (mountDisposed) fn();
      else unlistenSshAuthClosed = fn;
    });

    onCleanup(() => {
      mountDisposed = true;
      unlistenRemoteStatus?.();
      unlistenOpenEnvSwitcher?.();
      unlistenSwitchLocalEnv?.();
      unlistenSshAuthPrompt?.();
      unlistenSshAuthClosed?.();
    });

    const reportFrontendError = (message: string) => {
      void invoke("log_frontend_error", { message }).catch(() => {});
    };
    const onWindowError = (event: ErrorEvent) => {
      const detail = event.error instanceof Error ? event.error.stack || event.error.message : event.message;
      reportFrontendError(`window.error: ${detail || "unknown"} (${event.filename}:${event.lineno}:${event.colno})`);
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason =
        event.reason instanceof Error ? event.reason.stack || event.reason.message : String(event.reason ?? "unknown");
      reportFrontendError(`unhandledrejection: ${reason}`);
    };
    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);

    setPluginNoticeHandler((message, level) => {
      const toastKind = level === "error" || level === "warn" ? "error" : level === "success" ? "success" : "info";
      showToast(message, toastKind);
    });
    setPluginViewOpenHandler((viewKey) => {
      setActivePluginViewKey(viewKey);
      setView("plugin");
    });
    void pluginHost.init();

    const closeActiveWorkspaceTab = (): boolean => {
      if (view() !== "workspace") return false;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return false;
      if (!panelOpen()) return false;
      const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
      if (activeEl?.closest(".project-files") && tab() === "Files" && isConfiguredProject()) {
        setCloseFileTabSeq((n) => n + 1);
        return true;
      }
      if (activeEl?.closest(".xterm, .terminal-panel") && tab() === "Terminal") {
        setCloseTerminalTabSeq((n) => n + 1);
        return true;
      }
      if (activeEl?.closest(".brw-panel, .ag-browser-stage") && tab() === "Browser") {
        setCloseBrowserTabSeq((n) => n + 1);
        return true;
      }
      if (tab() === "Files" && isConfiguredProject()) {
        setCloseFileTabSeq((n) => n + 1);
        return true;
      }
      if (tab() === "Terminal") {
        setCloseTerminalTabSeq((n) => n + 1);
        return true;
      }
      if (tab() === "Browser") {
        setCloseBrowserTabSeq((n) => n + 1);
        return true;
      }
      return false;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isCompositionKey(event)) return;
      const mod = event.ctrlKey || event.metaKey;
      const comboFor = shortcutCombo;
      const targetEl = event.target instanceof Element ? event.target : null;
      const inMonaco = Boolean(targetEl?.closest(".monaco-editor"));
      const inTerminal = Boolean(targetEl?.closest(".xterm"));
      const inBrowser = Boolean(targetEl?.closest(".ag-browser-stage"));
      const matchesGlobalAction = (combo: string) => {
        if (shouldBypassGlobalShortcut(combo, { inMonaco, inTerminal, inBrowser, defaultPrevented: event.defaultPrevented })) {
          return false;
        }
        return matchesShortcutCombo(event, combo);
      };

      if (shouldCloseTabOnShortcut(event, { inTerminal, inBrowser })) {
        event.preventDefault();
        closeActiveWorkspaceTab();
        return;
      }

      if (matchesGlobalAction(comboFor("globalSearch"))) {
        event.preventDefault();
        setGlobalSearchOpen((prev) => !prev);
        return;
      }

      if (matchesGlobalAction(comboFor("quickOpen"))) {
        if (view() === "workspace" && isConfiguredProject()) {
          event.preventDefault();
          setQuickOpenVisible((prev) => !prev);
          return;
        }
      }

      if (matchesGlobalAction(comboFor("newChat"))) {
        if (view() === "workspace" && canStartNewChat()) {
          event.preventDefault();
          startNewChat();
          return;
        }
      }

      if (matchesGlobalAction(comboFor("openBtw"))) {
        if (view() === "workspace") {
          event.preventDefault();
          openBtwCard();
          return;
        }
      }

      if (matchesGlobalAction(comboFor("openSettings"))) {
        event.preventDefault();
        setView((prev) => (prev === "settings" ? "workspace" : "settings"));
        return;
      }

      if (matchesGlobalAction(comboFor("chatFind"))) {
        if (!inMonaco && !inTerminal && !inBrowser && view() === "workspace" && Boolean(messageListEl())) {
          event.preventDefault();
          setChatFindOpen((prev) => !prev);
          return;
        }
      }

      // Mod+Alt+F -> GlobalSearchModal (legacy alias)
      if (matchesShortcutCombo(event, "Mod+Alt+F")) {
        event.preventDefault();
        setGlobalSearchOpen((prev) => !prev);
        return;
      }

      // Mod+Shift+F -> Focus search inside Files workbench
      if (matchesShortcutCombo(event, "Mod+Shift+F")) {
        event.preventDefault();
        openFilesSearch();
        return;
      }

      // Ctrl+` -> Toggle Terminal
      if (matchesShortcutCombo(event, "Ctrl+`")) {
        event.preventDefault();
        if (view() !== "workspace") {
          noteManualBrowserPanelChange("Terminal", true);
          setView("workspace");
          setTab("Terminal");
          setInspector(true);
        } else if (workspaceMode() === "ide") {
          const nextTab: WorkbenchTab = tab() === "Terminal" ? "Files" : "Terminal";
          noteManualBrowserPanelChange(nextTab, true);
          setTab(nextTab);
        } else if (inspector() && tab() === "Terminal") {
          noteManualBrowserPanelChange("Terminal", false);
          setInspector(false);
        } else {
          noteManualBrowserPanelChange("Terminal", true);
          setTab("Terminal");
          setInspector(true);
        }
        return;
      }

      if (event.altKey && !mod && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        if (detectHostPlatform() === "macos" && isTextNavigationTarget(event.target)) return;
        if (!event.defaultPrevented && isConversationNavigationTarget(event.target)) {
          navigateConversation(event.key === "ArrowLeft" ? -1 : 1);
        }
        event.preventDefault();
        return;
      }

      // Suppress raw browser shortcuts in WebView2 / WebKitGTK (print, reload) without hijacking macOS Ctrl+P / Ctrl+R or Browser canvas shortcuts
      if (
        !inBrowser &&
        (event.key === "F5" ||
          matchesShortcutCombo(event, "Mod+R") ||
          matchesShortcutCombo(event, "Mod+Shift+R") ||
          matchesShortcutCombo(event, "Mod+P") ||
          matchesShortcutCombo(event, "Mod+Shift+P"))
      ) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const onNavigationClick = (event: MouseEvent) => {
      if ((event.button === 3 || event.button === 4) && isConversationNavigationTarget(event.target)) {
        event.preventDefault();
        navigateConversation(event.button === 3 ? -1 : 1);
      }
    };
    window.addEventListener("mouseup", onNavigationClick);

    // Suppress default WebView2 browser context menu (Back / Reload / Save As / Print / More Tools)
    // everywhere except native text inputs and Monaco editor.
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const targetEl = event.target instanceof Element ? event.target : null;
      if (targetEl) {
        if (targetEl.closest(".monaco-editor")) return;
        const editable = targetEl.closest('textarea, [contenteditable="true"], [contenteditable=""]');
        if (editable) return;
        const inputEl = targetEl.closest("input") as HTMLInputElement | null;
        if (
          inputEl &&
          !["checkbox", "radio", "button", "submit", "reset", "range", "color"].includes(
            (inputEl.type || "text").toLowerCase(),
          )
        ) {
          return;
        }
      }
      event.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);

    // Tauri close-guard, close-tab menu, drag-drop, notifications & conversations:updated events
    let unlistenClose: UnlistenFn | undefined;
    let unlistenCloseTab: UnlistenFn | undefined;
    let unlistenConvs: UnlistenFn | undefined;
    let unlistenWorkspaces: UnlistenFn | undefined;
    let unlistenAccountAuth: UnlistenFn | undefined;
    let unlistenDragDrop: UnlistenFn | undefined;
    let unlistenNotificationClick: UnlistenFn | undefined;
    let unlistenWindowFocus: UnlistenFn | undefined;
    let unlistenBrowserAiActivity: UnlistenFn | undefined;
    let mounted = true;

    let checkCloseAgain = false;
    async function handlePendingClose() {
      if (closeGuardBusy) {
        checkCloseAgain = true;
        return;
      }
      closeGuardBusy = true;
      let claimed: { requestToken: string; claimToken: string } | undefined;
      try {
        const request = await invoke<{ requestToken: string; claimToken: string; activeStreamCount: number } | null>("claim_close_request");
        if (!request || !mounted) return;
        const { requestToken, claimToken } = request;
        claimed = { requestToken, claimToken };
        const count = Math.max(request.activeStreamCount, activeStreamCount());
        if (count > 0 && !await askConfirm({
          title: closeGuard.title,
          message: closeGuard.message(count),
          confirmLabel: closeGuard.confirm,
          cancelLabel: closeGuard.cancel,
          tone: "danger",
        })) return;
        await allowExitAfterDraftSave(
          async () => {
            if (hasOpenDraftEditor()) return "failed";
            const outcome = await queuedDraftSave(true);
            return hasOpenDraftEditor() ? "failed" : outcome;
          },
          async () => {
            const choice = await askConfirmChoice({
              title: closeGuard.draftFailureTitle,
              message: hasOpenDraftEditor() ? closeGuard.draftEditorOpen : closeGuard.draftFailureMessage,
              confirmLabel: closeGuard.retryDraftSave,
              cancelLabel: closeGuard.returnToEditor,
              alternativeLabel: closeGuard.discardAndExit,
            });
            return choice === "confirm" ? "retry" : choice === "alternative" ? "discard" : "cancel";
          },
          async () => {
            if (mounted) {
              await pluginHost.deactivateAll().catch(() => {});
              await invoke("confirm_force_close", claimed);
            }
          },
        );
      } catch {
        if (mounted) showToast(closeGuard.exitFailed, "error");
      } finally {
        if (claimed && mounted) await invoke("finish_close_request", claimed).catch(() => {});
        closeGuardBusy = false;
        if (checkCloseAgain && mounted) {
          checkCloseAgain = false;
          void handlePendingClose();
        }
      }
    }
    void listen("app:close-requested", () => void handlePendingClose())
      .then((fn) => {
        if (mounted) {
          unlistenClose = fn;
          void handlePendingClose();
        } else fn();
      })
      .catch(() => {});

    void listen("app:close-active-tab", () => {
      if (mounted) closeActiveWorkspaceTab();
    })
      .then((fn) => {
        if (mounted) unlistenCloseTab = fn;
        else fn();
      })
      .catch(() => {});

    void listen<{ host?: string }>("conversations:updated", (event) => {
      const host = event.payload?.host || selectedHost();
      if (host && sessions[hostKey(host)]?.phase === "online") {
        void loadHistory(host, epochs.get(host));
      }
    })
      .then((fn) => {
        if (mounted) unlistenConvs = fn;
        else fn();
      })
      .catch(() => {});

    void listen<{ host?: string }>("workspaces:updated", (event) => {
      const host = event.payload?.host;
      if (!host || !mounted) return;
      lastAutoSyncedUncoveredSig.delete(host);
      void syncHostWorkspaceState(host).catch(() => {});
    })
      .then((fn) => {
        if (mounted) unlistenWorkspaces = fn;
        else fn();
      })
      .catch(() => {});

    void listen<{ host?: string; signedIn?: boolean }>("app:account-auth-changed", (event) => {
      const host = event.payload?.host;
      if (!host) return;
      if (event.payload?.signedIn) {
        void handleAccountSignedIn(host, false);
      } else {
        sharedQuotaTracker.recordLogout(host);
        setQuotaByHost(hostKey(host), null);
        quotaLastSyncedAt.delete(hostKey(host));
        setSessions(hostKey(host), "models", []);
      }
    })
      .then((fn) => {
        if (mounted) unlistenAccountAuth = fn;
        else fn();
      })
      .catch(() => {});

    void listen<BrowserAiActivityEvent>("browser-ai-activity", (event) => {
      if (!mounted || !event.payload) return;
      const decision = resolveBrowserAutoReveal({
        event: event.payload,
        currentSessionKey: chatKey(),
        isBrowserTabActive: tab() === "Browser",
        panelOpen: panelOpen(),
        userDismissedSessionKey: userDismissedBrowserRevealSession,
        hasAutoRevealedSessionKey: hasAutoRevealedBrowserSession,
      });
      userDismissedBrowserRevealSession = decision.nextUserDismissedSessionKey;
      hasAutoRevealedBrowserSession = decision.nextHasAutoRevealedSessionKey;
      if (!decision.shouldReveal && !decision.shouldRefresh) return;
      batch(() => {
        setBrowserActivated(true);
        if (decision.shouldReveal) {
          panelAutoCollapsed = false;
          selectPanel("Browser", { auto: true });
        }
        if (decision.shouldRefresh) {
          setBrowserAiActivitySeq((n) => n + 1);
        }
      });
    })
      .then((fn) => {
        if (mounted) unlistenBrowserAiActivity = fn;
        else fn();
      })
      .catch(() => {});

    type LocalDroppedFileData = {
      kind: "image" | "text" | "path_only";
      name: string;
      sizeBytes: number;
      isDir: boolean;
      mimeType?: string | null;
      base64?: string | null;
      dataUrl?: string | null;
      text?: string | null;
      truncated: boolean;
    };

    const overUnsupportedComposer = ({ x, y }: { x: number; y: number }) => {
      const card = document.elementFromPoint(x, y)?.closest(".chat-composer-card");
      return Boolean(card && !card.hasAttribute("data-native-drop-target"));
    };

    const handleNativeDroppedFiles = async (paths: readonly string[], point: { x: number; y: number }) => {
      if (paths.length === 0) return;
      if (overUnsupportedComposer(point)) {
        showToast(zh.nativeDropUnsupportedEditor, "info");
        return;
      }
      const editor = nativeComposerDrop;
      if (!editor || view() !== "workspace" || !canChat()) return;
      const hostObj = current();
      const hostKind = hostObj?.kind ?? "local";
      const wslDistro =
        hostKind === "wsl"
          ? hostObj?.wslDistro || hostObj?.alias.replace(/^wsl:/i, "")
          : undefined;
      const key = chatKey();
      const project = selectedPath();
      const selection = editor.locate(point);
      const draftText = drafts[key];
      const draftRevision = orderedDrafts[key]?.revision;
      const droppedParts: DraftPart[] = [];
      const droppedImages: ComposerImageAttachment[] = [];
      const droppedPastes: PastedTextCapsule[] = [];

      let imgCount = 0;
      let citeCount = 0;
      let attachCount = 0;
      let skippedCount = 0;
      let lastError = "";

      for (const rawPath of paths) {
        if (!rawPath || !rawPath.trim()) continue;
        if (isDroppedImagePath(rawPath)) {
          try {
            const res = await invoke<LocalDroppedFileData>("read_local_dropped_file", { path: rawPath });
            if (res.kind === "image" && res.base64 && res.dataUrl) {
              const prevImgs = composerImages[key] ?? [];
              const nextIndex = prevImgs.length + droppedImages.length + 1;
              const nextImg: ComposerImageAttachment = {
                id: `drop-img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                index: nextIndex,
                name: res.name || `image-${nextIndex}.png`,
                mimeType: res.mimeType || "image/png",
                base64: res.base64,
                previewUrl: res.dataUrl,
              };
              droppedImages.push(nextImg);
              droppedParts.push({ kind: "image", id: nextImg.id, text: `[Image #${nextIndex}]` });
              imgCount += 1;
            } else {
              skippedCount += 1;
            }
          } catch (err) {
            skippedCount += 1;
            lastError = String(err instanceof Error ? err.message : err);
          }
          continue;
        }

        const resolved = resolveDroppedPathForHost(rawPath, hostKind, wslDistro, project);
        if (resolved.kind === "citation") {
          droppedParts.push({ kind: "file", id: makeUid("file-tag"), text: resolved.citation });
          citeCount += 1;
          continue;
        }

        try {
          const res = await invoke<LocalDroppedFileData>("read_local_dropped_file", { path: rawPath });
          if (res.kind === "text" && res.text) {
            const prevPastes = composerPastes[key] ?? [];
            const nextCapsule: PastedTextCapsule = {
              id: `drop-file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              index: prevPastes.length + droppedPastes.length + 1,
              label: res.name || "file.txt",
              text: res.text,
              charCount: res.text.length,
              lineCount: res.text.split(/\r?\n/).length,
            };
            droppedPastes.push(nextCapsule);
            droppedParts.push({ kind: "paste", id: nextCapsule.id, text: `[附件 #${nextCapsule.index}]` });
            attachCount += 1;
          } else {
            skippedCount += 1;
          }
        } catch (err) {
          skippedCount += 1;
          lastError = String(err instanceof Error ? err.message : err);
        }
      }

      if (imgCount > 0 || citeCount > 0 || attachCount > 0) {
        if (chatKey() !== key || editor !== nativeComposerDrop || !canChat()) {
          showToast(zh.nativeDropScopeChanged, "info");
          return;
        }
        const unchanged = drafts[key] === draftText && orderedDrafts[key]?.revision === draftRevision;
        editor.insert(unchanged ? selection : undefined,
          droppedParts.flatMap((part) => [part, { kind: "text", text: " " }]), droppedImages, droppedPastes);
        const parts: string[] = [];
        if (imgCount > 0) parts.push(`${imgCount} 张图片`);
        if (citeCount > 0) parts.push(`${citeCount} 个文件引用`);
        if (attachCount > 0) parts.push(`${attachCount} 个文本附件`);
        const suffix = skippedCount > 0 ? `，另有 ${skippedCount} 项因体积过大或为二进制/目录已跳过` : "";
        showToast(`已添加 ${parts.join("、")}${suffix}`, "success");
      } else if (skippedCount > 0) {
        showToast(
          lastError || "远程主机仅支持拖入图片或 512 KB 以内的文本文件",
          "info",
        );
      }
    };

    const isPluginPackageDropPath = (rawPath: string) =>
      /\.(agplugin|zip)$/i.test(rawPath.trim());

    const isPluginSettingsVisible = () =>
      view() === "settings" && Boolean(document.querySelector(".plugin-settings-section"));

    const dispatchPluginDropState = (active: boolean) => {
      document.dispatchEvent(new CustomEvent("anticode:plugin-package-drag", { detail: { active } }));
    };

    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          const payload = event.payload;
          if (payload.type === "enter" || payload.type === "over") {
            const point = {
              x: payload.position.x / window.devicePixelRatio,
              y: payload.position.y / window.devicePixelRatio,
            };
            if (isPluginSettingsVisible()) {
              setNativeDropPoint(undefined);
              const paths = "paths" in payload && Array.isArray(payload.paths) ? payload.paths : [];
              dispatchPluginDropState(paths.length === 0 || paths.some(isPluginPackageDropPath));
            } else {
              dispatchPluginDropState(false);
              setNativeDropPoint(view() === "workspace" && canChat() && !overUnsupportedComposer(point) ? point : undefined);
            }
          } else if (payload.type === "leave") {
            setNativeDropPoint(undefined);
            dispatchPluginDropState(false);
          } else if (payload.type === "drop") {
            setNativeDropPoint(undefined);
            dispatchPluginDropState(false);
            if (isPluginSettingsVisible()) {
              const pkgPath = payload.paths.find(isPluginPackageDropPath);
              if (pkgPath) {
                document.dispatchEvent(
                  new CustomEvent("anticode:plugin-package-drop", { detail: { path: pkgPath } }),
                );
              }
              return;
            }
            void handleNativeDroppedFiles(payload.paths, {
              x: payload.position.x / window.devicePixelRatio,
              y: payload.position.y / window.devicePixelRatio,
            });
          }
        })
        .then((fn) => {
          if (mounted) unlistenDragDrop = fn;
          else fn();
        })
        .catch(() => {});
    } catch {
      // Non-Tauri browser environment
    }

    void listen<DesktopNotificationClickedPayload>("desktop-notification-clicked", (event) => {
      if (!mounted) return;
      const payload = event.payload;
      if (!payload) return;
      const host = payload.host?.trim() ?? "";
      const projectPath = payload.projectPath?.trim() ?? "";
      const cascadeId = payload.cascadeId?.trim() ?? "";
      if (host && cascadeId) {
        clearUnread(host, cascadeId);
        focusConversationFromNotification(host, projectPath, cascadeId);
      } else if (typeof window !== "undefined") {
        window.focus();
      }
    })
      .then((fn) => {
        if (mounted) unlistenNotificationClick = fn;
        else fn();
      })
      .catch(() => {});

    void isMainWindowFocused().then((focused) => {
      if (mounted) {
        setWindowFocused(focused && !document.hidden);
      }
    });

    const refreshActiveViewOnFocus = () => {
      if (document.hidden || view() !== "workspace") return;
      const h = selectedHost();
      const cid = activePersistedCascade();
      if (h && cid) clearUnread(h, cid);
      for (const hostObj of hosts()) {
        if (sessions[hostKey(hostObj.alias)]?.phase === "online") {
          void loadHistory(hostObj.alias, epochs.get(hostObj.alias), false, true);
        }
      }
    };

    const onWindowFocus = () => {
      setDocumentHidden(document.hidden);
      const focused = !document.hidden;
      setWindowFocused(focused);
      if (focused) refreshActiveViewOnFocus();
    };

    const onWindowBlur = () => {
      setWindowFocused(false);
    };

    const onVisibilityChange = () => {
      const hidden = document.hidden;
      setDocumentHidden(hidden);
      if (hidden) {
        setWindowFocused(false);
        return;
      }
      const focused = document.hasFocus();
      setWindowFocused(focused);
      if (focused) refreshActiveViewOnFocus();
    };

    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);

    try {
      void getCurrentWindow()
        .onFocusChanged(({ payload: focused }) => {
          if (!mounted) return;
          const nextFocused = Boolean(focused) && !document.hidden;
          setWindowFocused(nextFocused);
          if (nextFocused) refreshActiveViewOnFocus();
        })
        .then((fn) => {
          if (mounted) unlistenWindowFocus = fn;
          else fn();
        })
        .catch(() => {});
    } catch {
      // Non-Tauri browser environment
    }

    onCleanup(() => {
      mounted = false;
      void pluginHost.deactivateAll();
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mouseup", onNavigationClick);
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unlistenClose?.();
      unlistenCloseTab?.();
      unlistenConvs?.();
      unlistenWorkspaces?.();
      unlistenAccountAuth?.();
      unlistenDragDrop?.();
      unlistenNotificationClick?.();
      unlistenWindowFocus?.();
      unlistenBrowserAiActivity?.();
    });
  });

  onCleanup(() => {
    timers.forEach(clearTimeout);
    conflictTimers.forEach(clearInterval);
    if (toastTimer) clearTimeout(toastTimer);
  });

  // Official Antigravity architecture: persistent StreamAgentStateUpdates subscription
  // as the single source of truth for the active open conversation.
  const [conversationRefresh, setConversationRefresh] = createSignal(0);
  createEffect(() => {
    conversationRefresh();
    const host = selectedHost();
    const cascadeId = activePersistedCascade();
    const phase = session().phase;
    setReconnectingCascade("");
    if (!host || !cascadeId || phase !== "online") {
      setChatHydrating(false);
      void invoke("unsubscribe_conversation", { subscriptionId: null }).catch(() => {});
      return;
    }
    setChatHydrating(true);

    let disposed = false;
    let subscriptionId: number | null = null;

    untrack(() => {
      let activeProject = selectedPath();
      const epoch = epochs.get(host);
      let hydrated = false;
      let wasRunning = false;

      const initialKey = makeChatKey(host, activeProject, cascadeId);
      const existingInitial = chats[initialKey];
      if ((existingInitial?.messages?.length ?? 0) === 0) {
        setChats(initialKey, {
          cascadeId,
          messages: [],
          loading: true,
          pending: existingInitial?.pending ?? false,
          stopping: false,
          error: undefined,
          approvals: existingInitial?.approvals ?? [],
          diffs: existingInitial?.diffs ?? [],
          liveActivities: existingInitial?.liveActivities ?? [],
          planSteps: existingInitial?.planSteps ?? [],
          telemetry: existingInitial?.telemetry ?? null,
          speedHistory: existingInitial?.speedHistory ?? [],
          lastErrorDiagnosis: existingInitial?.lastErrorDiagnosis ?? null,
        });
      }

      const channel = new Channel<ConversationStreamEvent>();
      channel.onmessage = (event) => batch(() => {
        if (disposed || epochs.get(host) !== epoch) return;
        if (event.type === "reconnecting") {
          setReconnectingCascade(event.cascadeId);
          return;
        }
        if (event.type === "diffs") {
          const diffKey = makeChatKey(host, activeProject, event.cascadeId);
          const diffGuard = activeResends.get(diffKey);
          if (diffGuard && !diffGuard.sawLiveRunning) return;
          if (chats[diffKey]) {
            setChats(diffKey, "diffs", event.diffs);
          }
          return;
        }

        setReconnectingCascade("");
        setChatHydrating(false);
        const resolvedProject =
          event.type === "snapshot"
            ? activeProject || event.workspacePaths?.[0] || ""
            : activeProject;
        const finalKey = makeChatKey(host, resolvedProject, event.cascadeId);
        if (event.type === "snapshot" && !activeProject && resolvedProject) {
          const prevEmptyProjectKey = makeChatKey(host, "", event.cascadeId);
          activeProject = resolvedProject;
          if (selectedHost() === host && selectedCascade() === event.cascadeId) {
            migrateBrowserSessionKey(prevEmptyProjectKey, finalKey);
            selectPath(resolvedProject);
          }
        }

        const prevChat = chats[finalKey];
        const prevApprovals = [...(prevChat?.approvals ?? [])];
        const prevError = prevChat?.error;
        const resendGuard = activeResends.get(finalKey);
        if (resendGuard) {
          if (!resendGuard.targetStarted) return;
          const incomingYouCount =
            event.type === "snapshot"
              ? event.messages.filter((m) => m.role === "you").length
              : (() => {
                  const prevMsgs = prevChat?.messages ?? [];
                  const baseIdx = Math.min(event.baseIndex, prevMsgs.length);
                  return (
                    prevMsgs.slice(0, baseIdx).filter((m) => m.role === "you").length +
                    event.tailMessages.filter((m) => m.role === "you").length
                  );
                })();
          const hasNewTurn = incomingYouCount > resendGuard.prevYouCount;
          if (event.running && hasNewTurn) {
            resendGuard.sawLiveRunning = true;
          } else if (!resendGuard.sawLiveRunning || !hasNewTurn) {
            return;
          }
        }
        const effectiveRunning = event.running || Boolean(resendGuard);

        if (event.type === "snapshot") {
          const echo = pendingUserEcho[finalKey];
          if (echo) {
            const youCount = event.messages.filter((m) => m.role === "you").length;
            if (youCount > echo.prevYouCount || (!event.running && Boolean(event.error))) {
              setPendingUserEcho(finalKey, null);
            }
          }
          const prevMsgs = prevChat?.messages ?? [];
          const mergedMsgs = reconcileSnapshotMessages(prevMsgs, event.messages);
          // The first snapshot is sent before diffs are verified; keep cached diffs until the
          // "diffs" event lands. Later snapshots are authoritative, including an empty list.
          const nextDiffs =
            event.diffs.length > 0 || !resolvedProject || hydrated
              ? event.diffs
              : (prevChat?.diffs ?? []);
          const now = Date.now();
          const timing = resolveTurnTiming(prevChat, effectiveRunning, now);
          if (prevChat && prevMsgs.length === mergedMsgs.length) {
            for (let i = 0; i < mergedMsgs.length; i++) {
              if (mergedMsgs[i] !== prevMsgs[i]) {
                setChats(finalKey, "messages", i, replaceMessagePatch(prevMsgs[i], mergedMsgs[i]));
              }
            }
            setChats(finalKey, {
              cascadeId: event.cascadeId,
              loading: false,
              pending: effectiveRunning,
              stopping: effectiveRunning ? (prevChat.stopping ?? false) : false,
              approvals: event.approvals,
              diffs: nextDiffs,
              liveActivities: event.liveActivities,
              planSteps: event.planSteps,
              lastErrorDiagnosis: event.running ? null : (prevChat.lastErrorDiagnosis ?? null),
              error: event.error ?? undefined,
              lastActivityAt: now,
              turnStartedAtMs: timing.turnStartedAtMs,
              lastTurnDurationMs: timing.lastTurnDurationMs,
            });
          } else {
            setChats(finalKey, {
              cascadeId: event.cascadeId,
              messages: mergedMsgs,
              loading: false,
              pending: effectiveRunning,
              stopping: effectiveRunning ? (prevChat?.stopping ?? false) : false,
              approvals: event.approvals,
              diffs: nextDiffs,
              liveActivities: event.liveActivities,
              planSteps: event.planSteps,
              telemetry: prevChat?.telemetry ?? null,
              speedHistory: prevChat?.speedHistory ?? [],
              lastErrorDiagnosis: event.running ? null : (prevChat?.lastErrorDiagnosis ?? null),
              error: event.error ?? undefined,
              lastActivityAt: now,
              turnStartedAtMs: timing.turnStartedAtMs,
              lastTurnDurationMs: timing.lastTurnDurationMs,
            });
          }
        } else {
          // Fine-grained TurnDelta merge: preserves historical messages & base64 images in place!
          const now = Date.now();
          const timing = resolveTurnTiming(prevChat, effectiveRunning, now);
          const prevMsgs = prevChat?.messages ?? [];
          const baseIdx = Math.min(event.baseIndex, prevMsgs.length);
          const mergedTail = event.tailMessages.map((msg, i) => {
            const existing = prevMsgs[baseIdx + i];
            if (
              msg.preserveImages &&
              (!msg.images || msg.images.length === 0) &&
              existing?.images?.length
            ) {
              return { ...msg, images: existing.images };
            }
            return msg;
          });
          if (!prevChat) {
            setChats(finalKey, {
              cascadeId: event.cascadeId,
              messages: mergedTail,
              loading: false,
              pending: effectiveRunning,
              stopping: false,
              approvals: event.approvals,
              diffs: event.diffs ?? [],
              liveActivities: event.liveActivities,
              planSteps: event.planSteps,
              telemetry: null,
              speedHistory: [],
              lastErrorDiagnosis: null,
              error: event.error ?? undefined,
              lastActivityAt: now,
              turnStartedAtMs: timing.turnStartedAtMs,
              lastTurnDurationMs: timing.lastTurnDurationMs,
            });
          } else {
            const nextLen = baseIdx + mergedTail.length;
            if (prevMsgs.length === nextLen) {
              for (let i = 0; i < mergedTail.length; i++) {
                setChats(
                  finalKey,
                  "messages",
                  baseIdx + i,
                  replaceMessagePatch(prevMsgs[baseIdx + i], mergedTail[i]),
                );
              }
            } else {
              setChats(finalKey, "messages", [...prevMsgs.slice(0, baseIdx), ...mergedTail]);
            }
            setChats(finalKey, {
              cascadeId: event.cascadeId,
              loading: false,
              pending: effectiveRunning,
              stopping: effectiveRunning ? (prevChat.stopping ?? false) : false,
              approvals: event.approvals,
              ...(event.diffs !== undefined && event.diffs !== null ? { diffs: event.diffs } : {}),
              liveActivities: event.liveActivities,
              planSteps: event.planSteps,
              lastErrorDiagnosis: event.running ? null : (prevChat.lastErrorDiagnosis ?? null),
              error: event.error ?? undefined,
              lastActivityAt: now,
              turnStartedAtMs: timing.turnStartedAtMs,
              lastTurnDurationMs: timing.lastTurnDurationMs,
            });
          }
          const echoAfterDelta = pendingUserEcho[finalKey];
          if (echoAfterDelta) {
            const allMsgs = chats[finalKey]?.messages ?? [];
            const youCount = allMsgs.filter((m) => m.role === "you").length;
            if (youCount > echoAfterDelta.prevYouCount || (!event.running && Boolean(event.error))) {
              setPendingUserEcho(finalKey, null);
            }
          }
        }

        if (event.telemetry) {
          applyTelemetryEvent(finalKey, event.telemetry);
        }

        if (event.error && event.error !== prevError) {
          void diagnoseAndStoreError(finalKey, event.error);
        } else if (!event.error && !event.running && prevError) {
          setChats(finalKey, "lastErrorDiagnosis", null);
        }

        // Per-conversation auto-approval policy (strictly isolated by (host, cascadeId);
        // never auto-approves askQuestion / deploy / elicitation)
        if (event.approvals.length > 0) {
          const { shouldNotifyManual } = enforceConversationApprovalPolicy(
            host,
            resolvedProject,
            event.cascadeId,
            event.approvals,
            prevApprovals,
          );
          if (shouldNotifyManual) {
            notifyIfNeeded("approval", host, resolvedProject, event.cascadeId);
          }
        }

        hydrated = true;
        if (chatKey() === finalKey) scroll();

        const transitionedToIdle = !resendGuard && wasRunning && !event.running;
        wasRunning = event.running;

        // Keep sidebar history status synced immediately with live stream truth (no stale running dots)
        const hKey = hostKey(host);
        const histItems = history[hKey]?.items;
        if (histItems?.length) {
          const idx = histItems.findIndex((it) => it.cascadeId === event.cascadeId);
          if (idx >= 0) {
            const desiredStatus = effectiveRunning ? "running" : "idle";
            if (
              (effectiveRunning && histItems[idx].status !== "running") ||
              (!effectiveRunning && histItems[idx].status === "running")
            ) {
              setHistory(hKey, "items", idx, "status", desiredStatus);
            }
          }
        }

        if (transitionedToIdle) {
          endBrowserAiLeaseForSession(finalKey);
          void loadHistory(host, epoch);
          void refreshHostQuota(host);
          window.setTimeout(() => void refreshHostUsageDashboard(host, true), 1200);
          const currentDiffs = chats[finalKey]?.diffs ?? [];
          if (resolvedProject) {
            void refreshGitStatus(host, resolvedProject);
            if (currentDiffs.length > 0) {
              invalidateFileCandidates(host, resolvedProject);
            }
          }
          const latestMessages = chats[finalKey]?.messages ?? [];
          const lastMsg = latestMessages[latestMessages.length - 1];
          if (!event.error && !lastMsg?.cancelled) {
            notifyIfNeeded(
              "finished",
              host,
              resolvedProject,
              event.cascadeId,
              lastMsg?.role === "assistant" ? extractNextButtons(lastMsg.text).body : undefined,
            );
            void dispatchQueuedMessage(finalKey, host, resolvedProject, event.cascadeId);
          }
        }
      });

      const activeRoots = activeWorkspacePaths();
      void invoke<number>("subscribe_conversation", {
        host,
        cascadeId,
        project: activeProject || null,
        roots: activeRoots.length > 1 ? activeRoots : null,
        onUpdate: channel,
      })
        .then((id) => {
          if (disposed) {
            void invoke("unsubscribe_conversation", { subscriptionId: id }).catch(() => {});
          } else {
            subscriptionId = id;
          }
        })
        .catch((err) => {
          if (disposed || epochs.get(host) !== epoch || activeResends.has(initialKey)) return;
          setChats(initialKey, {
            cascadeId,
            messages: chats[initialKey]?.messages ?? [],
            loading: false,
            pending: false,
            error: String(err),
          });
        });
    });

    onCleanup(() => {
      disposed = true;
      setReconnectingCascade("");
      setChatHydrating(false);
      if (subscriptionId !== null) {
        void invoke("unsubscribe_conversation", { subscriptionId }).catch(() => {});
      }
    });
  });

  function open(alias: string, path = "", cascadeId = "", workspaceId?: string) {
    const resolvedCascade = cascadeId || (path ? ensureTempCascade(alias, path, false) : "");
    const persisted = persistedCascadeId(resolvedCascade);
    const resolvedWsId = (() => {
      if (workspaceId !== undefined) return workspaceId;
      if (!alias || !path) return "";
      const list = hostWorkspaces(alias);
      const norm = normalizeWorkspacePathKey(path);
      return (
        list.find((w) => normalizeWorkspacePathKey(w.primaryPath) === norm)?.id ??
        list.find((w) => w.paths.some((p) => normalizeWorkspacePathKey(p) === norm))?.id ??
        ""
      );
    })();
    batch(() => {
      selectHost(alias);
      selectPath(path);
      selectWorkspaceId(resolvedWsId);
      selectCascade(resolvedCascade);
      setCallback("");
      if (alias && persisted) {
        clearUnread(alias, persisted);
      }
    });
  }

  function openInWorkspace(alias: string, path = "", cascadeId = "", workspaceId?: string) {
    const resolvedCascade = cascadeId || (path ? ensureTempCascade(alias, path, false) : "");
    const current = currentConversationLocation();
    const next = { host: alias, project: path, cascade: resolvedCascade };
    if (!sameConversation(current, next)) {
      const history = conversationNavigation();
      setConversationNavigation(visitConversation(history.locations, history.index, current, next));
    }
    showConversationLocation(next, workspaceId);
  }

  function showConversationLocation({ host: alias, project: path, cascade: cascadeId }: ConversationLocation, workspaceId?: string) {
    if (alias !== selectedHost() || path !== selectedPath() || (workspaceId !== undefined && workspaceId !== selectedWorkspaceId())) {
      setOpenFileRequest(null);
    }
    open(alias, path, cascadeId, workspaceId);
    setView("workspace");
  }

  function startNewChat(host = selectedHost(), path?: string, workspaceId?: string) {
    if (!host) return;
    const configured = allConfiguredProjectPaths(host);
    const targetPath = resolveNewChatProjectPath(
      host === selectedHost() ? selectedPath() : "",
      configured,
      path,
    );
    if (targetPath && !configured.includes(targetPath)) return;
    const targetWorkspaceId = targetPath ? workspaceId : "";
    const current = selectedCascade();
    const sameWs = targetWorkspaceId === undefined || targetWorkspaceId === selectedWorkspaceId();
    const reuseExisting =
      selectedHost() === host &&
      selectedPath() === targetPath &&
      sameWs &&
      isTemporaryCascadeId(current) &&
      Boolean(current) &&
      isTempChatEmpty(host, targetPath, current);
    const tempId = reuseExisting ? current : ensureTempCascade(host, targetPath, true);
    closeCompactRail();
    openInWorkspace(host, targetPath, tempId, targetWorkspaceId);
    const key = makeChatKey(host, targetPath, tempId);
    setChats(key, {
      messages: [],
      loading: false,
      pending: false,
      stopping: false,
      error: undefined,
      approvals: [],
      diffs: [],
      liveActivities: [],
      planSteps: [],
      telemetry: null,
      speedHistory: [],
      lastErrorDiagnosis: null,
    });
    queueMicrotask(() => {
      if (chatKey() === key && composerInputRef?.isConnected) {
        composerInputRef.focus();
      }
    });
  }

  function clearPoll(host: string) {
    clearTimeout(timers.get(host));
    timers.delete(host);
    clearInterval(conflictTimers.get(host));
    conflictTimers.delete(host);
  }

  function startConflictWatcher(host: string, epoch: number) {
    clearInterval(conflictTimers.get(host));
    const check = async () => {
      if (epochs.get(host) !== epoch) {
        clearInterval(conflictTimers.get(host));
        conflictTimers.delete(host);
        return;
      }
      if (
        sessions[hostKey(host)]?.phase !== "online" ||
        !isSharedDataDirMode(sessions[hostKey(host)]?.dataDirMode)
      ) {
        clearInterval(conflictTimers.get(host));
        conflictTimers.delete(host);
        return;
      }
      try {
        const conflict = await invoke<OfficialConflict | null>("check_official_conflict", { host });
        if (epochs.get(host) !== epoch) return;
        if (conflict) {
          if (dismissedRuntimeConflict.get(host) !== epoch) {
            setSessions(hostKey(host), "runtimeConflict", conflict);
          }
        } else {
          setSessions(hostKey(host), "runtimeConflict", null);
        }
      } catch {
        // Ignore transient watcher errors
      }
    };
    conflictTimers.set(host, setInterval(() => void check(), 12_000));
  }

  function resetHostChats(host: string) {
    resetHostReadingTail(host);
    for (const key of Object.keys(chats)) {
      if ((JSON.parse(key) as string[])[0] === host) {
        setChats(key, {
          messages: [],
          pending: false,
          stopping: false,
          error: undefined,
          approvals: [],
          diffs: [],
          liveActivities: [],
          planSteps: [],
        });
      }
    }
    if (selectedHost() === host && tab() === "Git" && gitSubTab() === "changes") setInspector(false);
  }

  function finishDisconnect(host: string) {
    clearNativeSuggestionHostState(host);
    resetHostReadingTail(host);
    clearPoll(host);
    pendingResume.delete(host);
    epochs.set(host, (epochs.get(host) ?? 0) + 1);
    setSessions(hostKey(host), {
      phase: "offline",
      filesReady: false,
      models: undefined,
      model: undefined,
      error: undefined,
      conflict: null,
      runtimeConflict: null,
      dataDirMode: undefined,
      appDataDir: undefined,
      lsProxy: undefined,
      languageServerVersion: undefined,
      languageServerUpdate: null,
      upgrading: false,
    });
    setQuotaByHost(hostKey(host), null);
    quotaLastSyncedAt.delete(hostKey(host));
    setLsMemoryByHost(hostKey(host), null);
    setHistory(hostKey(host), { items: hostHistory(host).items, loading: false, error: undefined });
    if (selectedHost() === host) {
      selectCascade(selectedPath() ? ensureTempCascade(host, selectedPath(), false) : "");
    }
    for (const key of Object.keys(chats)) {
      if (key.startsWith(`["${host}",`)) {
        setChats(key, {
          messages: [],
          loading: false,
          pending: false,
          stopping: false,
          error: undefined,
          approvals: [],
          diffs: [],
          liveActivities: [],
          planSteps: [],
        });
      }
    }
  }

  // Adaptive global sidebar status sync for all online hosts so background conversations
  // update live (running -> background -> unread/finished) even while viewing another chat.
  // Memoized so streaming deltas (which touch `chats`) do not restart the poll timer.
  const onlineHostAliases = createMemo(
    () =>
      hosts()
        .map((h) => h.alias)
        .filter((alias) => sessions[hostKey(alias)]?.phase === "online"),
    [] as string[],
    { equals: (a, b) => a.length === b.length && a.every((alias, i) => alias === b[i]) },
  );
  const historySyncIntervalMs = createMemo<number | null>(() => {
    const onlineHosts = onlineHostAliases();
    const hasAnyActive = onlineHosts.some((alias) => {
      const items = hostHistory(alias).items;
      if (items.some((it) => it.status === "running" || it.status === "background" || it.status === "waiting")) {
        return true;
      }
      for (const key of Object.keys(chats)) {
        if (!key.startsWith(`["${alias}",`)) continue;
        const c = chats[key];
        if (c?.pending) return true;
        if ((c?.messages ?? []).some((m) => (m.segments ?? []).some((seg) => seg.kind === "task" && seg.status === "running"))) {
          return true;
        }
      }
      return false;
    });
    const hasAnyStandby =
      !hasAnyActive &&
      onlineHosts.some((alias) =>
        hostHistory(alias).items.some((it) => it.status === "standby"),
      );
    const notificationsEnabled = normalizeNotificationSettings(settings()).notificationsEnabled;
    return resolveHistorySyncIntervalMs({
      documentHidden: documentHidden(),
      notificationsEnabled,
      hasAnyActive,
      hasAnyStandby,
    });
  });
  createEffect(() => {
    const onlineHosts = onlineHostAliases();
    const intervalMs = historySyncIntervalMs();
    if (onlineHosts.length === 0 || intervalMs === null) return;
    const timer = window.setInterval(() => {
      for (const alias of onlineHosts) {
        if (sessions[hostKey(alias)]?.phase === "online") {
          void loadHistory(alias, epochs.get(alias), false, true);
        }
      }
    }, intervalMs);
    onCleanup(() => window.clearInterval(timer));
  });

  async function loadHistory(
    host: string,
    epoch = epochs.get(host),
    forceRefresh = false,
    silent = false,
  ) {
    if (epochs.get(host) !== epoch) return;
    if (silent && historySyncInflight.has(host)) return;
    historySyncInflight.add(host);
    const prevItems = hostHistory(host).items;
    if (!silent) {
      setHistory(hostKey(host), { items: prevItems, loading: true, error: undefined });
    }
    try {
      const items = await invoke<ConversationSummary[]>("list_conversations", { host, forceRefresh });
      if (epochs.get(host) === epoch) {
        // Detect background transitions on non-selected conversations to keep unread/notifications live
        if (prevItems.length > 0) {
          const prevById = new Map(prevItems.map((it) => [it.cascadeId, it]));
          const activeHost = selectedHost();
          const activeCid = selectedCascade();
          for (const conv of items) {
            const isSelected = host === activeHost && conv.cascadeId === activeCid;
            if (isSelected) continue;
            const prev = prevById.get(conv.cascadeId);
            const projectPath = conv.workspacePaths[0] || "";
            const cachedKey = makeChatKey(host, projectPath, conv.cascadeId);
            const cachedChat = chats[cachedKey];
            const wasActive =
              prev?.status === "running" ||
              prev?.status === "background" ||
              Boolean(cachedChat?.pending);
            const isNowActive = conv.status === "running" || conv.status === "background";
            if (conv.status === "waiting" && prev?.status !== "waiting") {
              notifyIfNeeded("approval", host, projectPath, conv.cascadeId);
            } else if (wasActive && !isNowActive) {
              if (cachedChat?.pending) {
                setChats(cachedKey, "pending", false);
              }
              if (conv.status !== "canceled" && conv.status !== "standby") {
                notifyIfNeeded("finished", host, projectPath, conv.cascadeId);
              }
            } else if (
              !isNowActive &&
              conv.status !== "standby" &&
              prev &&
              conv.stepCount > prev.stepCount &&
              conv.updatedAt &&
              conv.updatedAt !== prev.updatedAt
            ) {
              notifyIfNeeded("finished", host, projectPath, conv.cascadeId);
            }
          }
        }

        setHistory(hostKey(host), { items, loading: false, error: undefined });
        if (!silent) {
          lastAutoSyncedUncoveredSig.delete(host);
          try {
            await syncHostWorkspaceState(host, epoch);
          } catch {
            // Ignore non-fatal project sync refresh error
          }
        } else {
          const uncoveredSig = collectUncoveredConversationPathSignature(
            hostWorkspaces(host),
            items,
            settings().hiddenProjects?.[host] ?? [],
          );
          if (!uncoveredSig) {
            lastAutoSyncedUncoveredSig.delete(host);
          } else if (uncoveredSig !== lastAutoSyncedUncoveredSig.get(host)) {
            lastAutoSyncedUncoveredSig.set(host, uncoveredSig);
            void syncHostWorkspaceState(host, epoch).catch(() => {});
          }
        }
      }
    } catch (error) {
      if (epochs.get(host) === epoch && !silent) {
        setHistory(hostKey(host), { items: hostHistory(host).items, loading: false, error: String(error) });
      }
    } finally {
      historySyncInflight.delete(host);
    }
  }

  async function resumeConversation(
    host: string,
    projectPath: string,
    conv: ConversationSummary,
    recordVisit = true,
    workspaceId?: string,
  ) {
    const matchedWs =
      (workspaceId ? hostWorkspaces(host).find((w) => w.id === workspaceId) : undefined) ??
      matchConversationWorkspace(hostWorkspaces(host), conv.workspacePaths);
    const resolvedPath = matchedWs?.primaryPath || projectPath || conv.workspacePaths[0] || "";
    const resolvedWsId = matchedWs?.id ?? workspaceId ?? "";
    if (recordVisit) openInWorkspace(host, resolvedPath, conv.cascadeId, resolvedWsId);
    else showConversationLocation({ host, project: resolvedPath, cascade: conv.cascadeId }, resolvedWsId);
    const currentPhase = sessions[hostKey(host)]?.phase ?? "offline";
    if (currentPhase !== "online") {
      pendingResume.set(host, { projectPath: resolvedPath, conv, workspaceId: resolvedWsId });
      if (currentPhase === "offline" && !sessions[hostKey(host)]?.conflict) {
        void connect(host);
      }
      return;
    }
    pendingResume.delete(host);
    // Switching selectedCascade above automatically activates the persistent
    // subscribe_conversation stream, which immediately hydrates and tracks live updates.
  }

  function sortConversations(items: ConversationSummary[]): ConversationSummary[] {
    return [...items].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const ua = a.updatedAt ?? a.createdAt ?? "";
      const ub = b.updatedAt ?? b.createdAt ?? "";
      if (ua !== ub) return ub.localeCompare(ua);
      return a.cascadeId.localeCompare(b.cascadeId);
    });
  }

  // Sidebar Project & Workspace Management Handlers
  async function toggleProjectCollapse(host: string, projectPath: string, workspaceId?: string) {
    const currentMap = { ...(settings().collapsedProjects ?? {}) };
    const existing = [...(currentMap[host] ?? [])];
    const targetKey = workspaceId || projectPath;
    const targetNorm = normalizePath(projectPath);
    const idIdx = existing.indexOf(targetKey);
    const pathIdx = existing.findIndex((p) => normalizePath(p) === targetNorm);
    if (idIdx >= 0 || pathIdx >= 0) {
      const nextList = existing.filter((p) => p !== targetKey && normalizePath(p) !== targetNorm);
      if (nextList.length > 0) currentMap[host] = nextList;
      else delete currentMap[host];
    } else {
      existing.push(targetKey);
      currentMap[host] = existing;
    }
    await patchAppSettings({ collapsedProjects: currentMap });
  }

  async function togglePinProject(host: string, projectPath: string, nextPinned: boolean, workspaceId?: string) {
    const currentMap = { ...(settings().pinnedProjects ?? {}) };
    const targetKey = workspaceId || projectPath;
    const targetNorm = normalizePath(projectPath);
    const existing = (currentMap[host] ?? []).filter((p) => p !== targetKey && normalizePath(p) !== targetNorm);
    if (nextPinned) {
      existing.push(targetKey);
    }
    if (existing.length > 0) currentMap[host] = existing;
    else delete currentMap[host];
    await patchAppSettings({ pinnedProjects: currentMap });
  }

  function runHostWorkspaceFetch(host: string, expectedEpoch?: number): Promise<Workspace[]> {
    return Promise.all([
      invoke<string[]>("list_host_projects", { host }),
      listHostWorkspaces(host),
    ]).then(([syncedProjects, syncedWorkspaces]) => {
      if (expectedEpoch === undefined || epochs.get(host) === expectedEpoch) {
        setProjects((prev) => ({ ...prev, [host]: syncedProjects }));
        setWorkspacesByHost((prev) => ({ ...prev, [host]: syncedWorkspaces }));
      }
      return syncedWorkspaces;
    });
  }

  function syncHostWorkspaceState(host: string, expectedEpoch?: number): Promise<Workspace[]> {
    let entry = workspaceSyncQueues.get(host);
    if (!entry) {
      entry = {
        inflight: null,
        dirty: false,
        hasNextEpoch: false,
        nextEpoch: undefined,
        nextPromise: null,
        resolveNext: null,
        rejectNext: null,
      };
      workspaceSyncQueues.set(host, entry);
    }

    if (entry.inflight) {
      entry.dirty = true;
      if (!entry.hasNextEpoch) {
        entry.hasNextEpoch = true;
        entry.nextEpoch = expectedEpoch;
      } else if (expectedEpoch === undefined || entry.nextEpoch !== expectedEpoch) {
        entry.nextEpoch = undefined;
      }
      if (!entry.nextPromise) {
        entry.nextPromise = new Promise<Workspace[]>((resolve, reject) => {
          entry!.resolveNext = resolve;
          entry!.rejectNext = reject;
        });
      }
      return entry.nextPromise;
    }

    const startPass = (passEpoch?: number): Promise<Workspace[]> => {
      const p = runHostWorkspaceFetch(host, passEpoch).finally(() => {
        if (entry!.dirty) {
          entry!.dirty = false;
          const trailingEpoch = entry!.nextEpoch;
          entry!.hasNextEpoch = false;
          entry!.nextEpoch = undefined;
          const resolveTrailing = entry!.resolveNext;
          const rejectTrailing = entry!.rejectNext;
          entry!.nextPromise = null;
          entry!.resolveNext = null;
          entry!.rejectNext = null;
          const nextRun = startPass(trailingEpoch);
          nextRun.then(
            (list) => resolveTrailing?.(list),
            (err) => rejectTrailing?.(err),
          );
        } else {
          entry!.inflight = null;
          if (!entry!.nextPromise) {
            workspaceSyncQueues.delete(host);
          }
        }
      });
      entry!.inflight = p;
      return p;
    };

    return startPass(expectedEpoch);
  }

  async function applyUpdatedWorkspace(host: string, updated: Workspace) {
    const previousActive = activeWorkspace();
    const wasSelected =
      selectedHost() === host &&
      (previousActive?.id === updated.id || selectedWorkspaceId() === updated.id);
    const oldPrimary = selectedPath();
    const oldPaths = previousActive?.paths ?? [];
    const currentCascade = selectedCascade();
    const synced = await syncHostWorkspaceState(host);
    const fresh = synced.find((w) => w.id === updated.id) ?? updated;
    setWorkspaceModal((prev) =>
      prev && prev.kind === "manage" && prev.host.alias === host && prev.workspace.id === fresh.id
        ? { ...prev, workspace: fresh }
        : prev,
    );
    if (wasSelected) {
      const primaryChanged = Boolean(oldPrimary) && oldPrimary !== fresh.primaryPath;
      const pathsChanged =
        oldPaths.length !== fresh.paths.length ||
        oldPaths.some((p, idx) => p !== fresh.paths[idx]);
      batch(() => {
        if (primaryChanged && currentCascade) {
          const oldKey = makeChatKey(host, oldPrimary, currentCascade);
          const newKey = makeChatKey(host, fresh.primaryPath, currentCascade);
          if (oldKey !== newKey) {
            migrateBrowserSessionKey(oldKey, newKey);
            if (chats[oldKey]) {
              setChats(newKey, { ...chats[oldKey] });
            }
            const pendingDraft = readComposerDraft(oldKey);
            if (hasComposerDraftContent(pendingDraft) && !hasComposerDraftContent(readComposerDraft(newKey))) {
              writeComposerDraft(newKey, pendingDraft);
              writeComposerDraft(oldKey, { rawText: "", images: [], quotes: [], pastedBlocks: [] });
            }
            const queued = queues[oldKey];
            if (queued?.length) {
              const edit = queuedEdit();
              if (edit?.key === oldKey && queued.some((item) => item.id === edit.id)) {
                setQueuedEdit({ ...edit, key: newKey });
              }
              setQueues(newKey, [...(queues[newKey] ?? []), ...queued]);
              setQueues(oldKey, []);
            }
            const failed = failedComposerDrafts[oldKey];
            if (failed?.length) {
              setFailedComposerDrafts(newKey, [...(failedComposerDrafts[newKey] ?? []), ...failed]);
              setFailedComposerDrafts(oldKey, undefined);
            }
            if (pendingUserEcho[oldKey]) {
              setPendingUserEcho(newKey, pendingUserEcho[oldKey]);
              setPendingUserEcho(oldKey, null);
            }
            const existingBtw = btwThreads[oldKey];
            if (existingBtw?.length) {
              setBtwThreads(newKey, [...existingBtw]);
              setBtwThreads(oldKey, []);
            }
            if (isTemporaryCascadeId(currentCascade)) {
              const oldScope = makeProjectScopeKey(host, oldPrimary);
              const newScope = makeProjectScopeKey(host, fresh.primaryPath);
              if (activeTempByProject.get(oldScope) === currentCascade) {
                activeTempByProject.delete(oldScope);
                activeTempByProject.set(newScope, currentCascade);
              }
              const oldPos = readingPositions.get(oldKey);
              if (oldPos) {
                readingPositions.set(newKey, oldPos);
                readingPositions.delete(oldKey);
              }
            }
          }
        }
        if (primaryChanged) {
          const oldScope = makeProjectScopeKey(host, oldPrimary);
          const newScope = makeProjectScopeKey(host, fresh.primaryPath);
          const oldRecent = recentFilesByProject[oldScope];
          if (oldRecent?.length && !(recentFilesByProject[newScope]?.length)) {
            setRecentFilesByProject(newScope, [...oldRecent]);
          }
        }
        selectWorkspaceId(fresh.id);
        if (selectedPath() !== fresh.primaryPath) {
          selectPath(fresh.primaryPath);
        }
        if ((primaryChanged || pathsChanged) && persistedCascadeId(currentCascade)) {
          setConversationRefresh((r) => r + 1);
        }
      });
    }
    fileCandidates.invalidate({
      host,
      project: fresh.primaryPath,
      roots: fresh.paths.length > 1 ? fresh.paths : undefined,
    });
    if (oldPrimary && (oldPrimary !== fresh.primaryPath || oldPaths.length !== fresh.paths.length)) {
      fileCandidates.invalidate({
        host,
        project: oldPrimary,
        roots: oldPaths.length > 1 ? oldPaths : undefined,
      });
    }
  }

  async function renameProjectAlias(host: string, projectPath: string, nextAlias: string, workspaceId?: string) {
    if (workspaceId) {
      try {
        const updated = await renameWorkspaceApi(host, workspaceId, nextAlias);
        // Clear any legacy projectAliases override for single-dir workspaces so the new name takes effect cleanly.
        const legacyMap = settings().projectAliases?.[host];
        if (legacyMap && Object.keys(legacyMap).some((k) => normalizePath(k) === normalizePath(projectPath))) {
          const nextAliases: Record<string, Record<string, string>> = {};
          for (const [h, entries] of Object.entries(settings().projectAliases ?? {})) {
            nextAliases[h] = { ...entries };
          }
          const hostMap = nextAliases[host] ?? {};
          for (const k of Object.keys(hostMap)) {
            if (normalizePath(k) === normalizePath(projectPath)) delete hostMap[k];
          }
          if (Object.keys(hostMap).length > 0) nextAliases[host] = hostMap;
          else delete nextAliases[host];
          await patchAppSettings({ projectAliases: nextAliases });
        }
        await applyUpdatedWorkspace(host, updated);
        return;
      } catch (err) {
        showToast(`重命名工作区失败：${String(err)}`, "error");
        return;
      }
    }
    const currentMap: Record<string, Record<string, string>> = {};
    for (const [h, entries] of Object.entries(settings().projectAliases ?? {})) {
      currentMap[h] = { ...entries };
    }
    const hostMap = currentMap[host] ?? {};
    const targetNorm = normalizePath(projectPath);
    for (const k of Object.keys(hostMap)) {
      if (normalizePath(k) === targetNorm) delete hostMap[k];
    }
    const trimmed = nextAlias.trim();
    if (trimmed) {
      hostMap[projectPath] = trimmed;
    }
    if (Object.keys(hostMap).length > 0) currentMap[host] = hostMap;
    else delete currentMap[host];
    await patchAppSettings({ projectAliases: currentMap });
  }

  async function switchWorkspacePrimaryDir(host: string, workspaceId: string, dirPath: string) {
    try {
      const updated = await setWorkspacePrimaryDirApi(host, workspaceId, dirPath);
      await applyUpdatedWorkspace(host, updated);
      showToast(`已将主目录切换为 ${basename(updated.primaryPath)}`, "success");
    } catch (error) {
      showToast(`切换主目录失败：${String(error)}`, "error");
    }
  }

  async function deleteWorkspaceWithConfirm(host: string, ws: Workspace) {
    const label = workspaceDisplayName(host, ws);
    const confirmed = await askConfirm({
      title: "删除工作区",
      message:
        ws.paths.length > 1
          ? `确定要从侧边栏移除多目录工作区「${label}」（共 ${ws.paths.length} 个目录）吗？磁盘文件与历史对话不会被删除。`
          : zh.confirmedMessage(label),
      confirmLabel: "删除工作区",
      tone: "warn",
    });
    if (!confirmed) return;
    try {
      const saved = await deleteWorkspaceApi(host, ws.id, true);
      setSettings(normalizeAppSettings(saved));
      const remaining = await syncHostWorkspaceState(host);
      if (
        selectedHost() === host &&
        (selectedWorkspaceId() === ws.id || normalizePath(selectedPath()) === normalizePath(ws.primaryPath))
      ) {
        const nextWs = remaining[0];
        open(host, nextWs?.primaryPath ?? "", "", nextWs?.id ?? "");
      }
      showToast(`已移除工作区「${label}」`, "success");
    } catch (error) {
      showToast(`删除工作区失败：${String(error)}`, "error");
    }
  }

  async function hideProject(host: string, projectPath: string, workspaceId?: string) {
    const ws = workspaceId ? hostWorkspaces(host).find((w) => w.id === workspaceId) : undefined;
    if (ws && ws.paths.length > 1) {
      await deleteWorkspaceWithConfirm(host, ws);
      return;
    }
    const label = ws ? workspaceDisplayName(host, ws) : projectAliasFor(host, projectPath) || basename(projectPath);
    const confirmed = await askConfirm({
      title: zh.confirmedTitle,
      message: zh.confirmedMessage(label),
      confirmLabel: zh.confirmedConfirmLabel,
      tone: "warn",
    });
    if (!confirmed) return;
    try {
      const saved = await invoke<AppSettings>("hide_project", { host, path: projectPath });
      setSettings(normalizeAppSettings(saved));
      const targetNorm = normalizePath(projectPath);
      const remaining = await syncHostWorkspaceState(host);
      if (selectedHost() === host && normalizePath(selectedPath()) === targetNorm) {
        const nextWs = remaining[0];
        open(host, nextWs?.primaryPath ?? "", "", nextWs?.id ?? "");
      }
      showToast(zh.hideProject(label), "success");
    } catch (error) {
      showToast(zh.hideProject2(String(error)), "error");
    }
  }

  async function unhideProject(host: string, projectPath: string) {
    try {
      const saved = await invoke<AppSettings>("unhide_project", { host, path: projectPath });
      setSettings(normalizeAppSettings(saved));
      await refresh();
      showToast(zh.unhideProject(basename(projectPath)), "success");
    } catch (error) {
      showToast(zh.unhideProject2(String(error)), "error");
    }
  }

  async function revealInExplorer(host: string, path: string) {
    try {
      await invoke("reveal_in_explorer", { host, path });
    } catch (error) {
      showToast(zh.revealInExplorer(String(error)), "error");
    }
  }

  async function openInExternalEditor(host: string, path: string, line?: number, column?: number) {
    try {
      await invoke("open_in_external_editor", {
        host,
        path,
        line: line ?? null,
        column: column ?? null,
        editor: settings().externalEditor || "auto",
      });
    } catch (error) {
      showToast(zh.openInExternalEditor(String(error)), "error");
    }
  }

  async function setConversationPinned(host: string, conv: ConversationSummary, nextPinned: boolean) {
    const epoch = epochs.get(host);
    try {
      const updated = await invoke<ConversationSummary | null>("update_conversation", {
        host,
        cascadeId: conv.cascadeId,
        pinned: nextPinned,
      });
      if (epochs.get(host) !== epoch) return;
      const nextItems = hostHistory(host).items.map((item) =>
        item.cascadeId === conv.cascadeId
          ? {
              ...item,
              pinned: updated?.pinned ?? nextPinned,
              title: updated?.title || item.title,
              updatedAt: updated?.updatedAt ?? item.updatedAt,
            }
          : item,
      );
      setHistory(hostKey(host), "items", sortConversations(nextItems));
    } catch (error) {
      if (epochs.get(host) === epoch) {
        setHistory(hostKey(host), "error", String(error));
      }
    }
  }

  async function renameConversationDirect(host: string, conv: ConversationSummary, nextTitle: string) {
    const title = nextTitle.trim();
    if (!title) return;
    const epoch = epochs.get(host);
    try {
      const updated = await invoke<ConversationSummary | null>("update_conversation", {
        host,
        cascadeId: conv.cascadeId,
        title,
      });
      if (epochs.get(host) !== epoch) return;
      const nextItems = hostHistory(host).items.map((item) =>
        item.cascadeId === conv.cascadeId
          ? {
              ...item,
              title: updated?.title || title,
              updatedAt: updated?.updatedAt ?? item.updatedAt,
            }
          : item,
      );
      setHistory(hostKey(host), "items", sortConversations(nextItems));
    } catch (error) {
      showToast(zh.renameConversationDirect(String(error)), "error");
    }
  }

  async function setConversationArchived(host: string, conv: ConversationSummary, nextArchived: boolean) {
    const epoch = epochs.get(host);
    try {
      const updated = await invoke<ConversationSummary | null>("update_conversation", {
        host,
        cascadeId: conv.cascadeId,
        archived: nextArchived,
      });
      if (epochs.get(host) !== epoch) return;
      const nextItems = hostHistory(host).items.map((item) =>
        item.cascadeId === conv.cascadeId
          ? {
              ...item,
              archived: updated?.archived ?? nextArchived,
              updatedAt: updated?.updatedAt ?? item.updatedAt,
            }
          : item,
      );
      setHistory(hostKey(host), "items", sortConversations(nextItems));
      showToast(
        nextArchived ? zh.setConversationArchived : zh.setConversationArchived2,
        "success",
        nextArchived
          ? { label: commonText.undo, run: () => void setConversationArchived(host, conv, false) }
          : undefined,
      );
    } catch (error) {
      showToast(zh.setConversationArchived5(nextArchived ? zh.setConversationArchived3 : zh.setConversationArchived4, String(error)), "error");
    }
  }

  async function batchArchiveConversations(host: string, cascadeIds: string[], nextArchived: boolean) {
    if (cascadeIds.length === 0) return;
    const epoch = epochs.get(host);
    const idSet = new Set(cascadeIds);
    let succeeded = 0;
    for (const cascadeId of cascadeIds) {
      try {
        await invoke("update_conversation", { host, cascadeId, archived: nextArchived });
        succeeded += 1;
      } catch {
        // Continue remaining items
      }
    }
    if (epochs.get(host) !== epoch) return;
    if (succeeded > 0) {
      const nextItems = hostHistory(host).items.map((item) =>
        idSet.has(item.cascadeId) ? { ...item, archived: nextArchived } : item,
      );
      setHistory(hostKey(host), "items", sortConversations(nextItems));
      showToast(nextArchived ? zh.batchArchiveConversations(succeeded) : zh.batchArchiveConversations2(succeeded), "success");
    }
  }

  async function deleteConversationDirect(host: string, conv: ConversationSummary) {
    const label = conv.title || t.sidebar.untitledConversation;
    const confirmed = await askConfirm({
      title: t.sidebar.deleteConversation,
      message: t.sidebar.confirmDeleteConversation(label),
      confirmLabel: t.sidebar.deleteConversation,
      tone: "danger",
    });
    if (!confirmed) return;
    const epoch = epochs.get(host);
    try {
      await invoke("delete_conversation", { host, cascadeId: conv.cascadeId });
      if (epochs.get(host) !== epoch) return;
      setHistory(
        hostKey(host),
        "items",
        hostHistory(host).items.filter((item) => item.cascadeId !== conv.cascadeId),
      );
      clearUnread(host, conv.cascadeId);
      const isActiveDeleted = selectedHost() === host && selectedCascade() === conv.cascadeId;
      const fallbackPath = isConfiguredProject() ? selectedPath() : "";
      const fallback = isActiveDeleted ? ensureTempCascade(host, fallbackPath, false) : "";
      clearDeletedConversationDrafts(host, new Set([conv.cascadeId]));
      clearDeletedConversationApprovals(host, new Set([conv.cascadeId]));
      batch(() => {
        if (isActiveDeleted && selectedPath() !== fallbackPath) {
          selectPath(fallbackPath);
          if (!fallbackPath) selectWorkspaceId("");
        }
        clearDeletedReadingState(host, new Set([conv.cascadeId]), fallback);
        if (isActiveDeleted) {
          selectCascade(fallback);
        }
      });
      showToast(zh.deleteConversationDirect, "success");
    } catch (error) {
      if (epochs.get(host) === epoch) {
        setHistory(hostKey(host), "error", String(error));
      }
    }
  }

  async function batchDeleteConversations(host: string, cascadeIds: string[]) {
    if (cascadeIds.length === 0) return;
    const confirmed = await askConfirm({
      title: zh.confirmedTitle2,
      message: zh.confirmedMessage2(cascadeIds.length),
      confirmLabel: zh.confirmedConfirmLabel2(cascadeIds.length),
      tone: "danger",
    });
    if (!confirmed) return;
    const epoch = epochs.get(host);
    const deleted = new Set<string>();
    for (const cascadeId of cascadeIds) {
      try {
        await invoke("delete_conversation", { host, cascadeId });
        deleted.add(cascadeId);
        clearUnread(host, cascadeId);
      } catch {
        // Continue remaining deletions
      }
    }
    if (epochs.get(host) !== epoch) return;
    if (deleted.size > 0) {
      const isActiveDeleted = selectedHost() === host && deleted.has(selectedCascade());
      const fallbackPath = isConfiguredProject() ? selectedPath() : "";
      const fallback = isActiveDeleted ? ensureTempCascade(host, fallbackPath, false) : "";
      clearDeletedConversationDrafts(host, deleted);
      clearDeletedConversationApprovals(host, deleted);
      batch(() => {
        if (isActiveDeleted && selectedPath() !== fallbackPath) {
          selectPath(fallbackPath);
          if (!fallbackPath) selectWorkspaceId("");
        }
        clearDeletedReadingState(host, deleted, fallback);
        setHistory(
          hostKey(host),
          "items",
          hostHistory(host).items.filter((item) => !deleted.has(item.cascadeId)),
        );
        if (isActiveDeleted) {
          selectCascade(fallback);
        }
      });
      showToast(zh.batchDeleteConversations(deleted.size), "success");
    }
  }

  async function forkConversation(host: string, cascadeId: string, stepIndex?: number, fallbackProject?: string) {
    if (!host || !cascadeId || hasResendingCascade(host, cascadeId)) return;
    try {
      const result = await invoke<ForkResult>("fork_conversation", {
        host,
        cascadeId,
        stepIndex: stepIndex ?? null,
      });
      const targetProject = fallbackProject || selectedPath() || "";
      await loadHistory(host, epochs.get(host), true);
      const found = hostHistory(host).items.find((it) => it.cascadeId === result.cascadeId);
      const conv: ConversationSummary = found ?? {
        cascadeId: result.cascadeId,
        title: zh.convTitle(result.cascadeId.slice(0, 8)),
        stepCount: 0,
        status: "idle",
        workspaceUris: [],
        workspacePaths: targetProject ? [targetProject] : [],
        archived: false,
        pinned: false,
      };
      showToast(zh.forkConversation, "success");
      await resumeConversation(host, targetProject || conv.workspacePaths[0] || "", conv);
    } catch (error) {
      showToast(zh.forkConversation2(String(error)), "error");
    }
  }

  async function moveConversationProject(
    host: string,
    conv: ConversationSummary,
    targetProjectPath: string,
    targetWorkspaceId?: string,
  ) {
    if (!host || !targetProjectPath) return;
    const epoch = epochs.get(host);
    const targetWs = targetWorkspaceId
      ? hostWorkspaces(host).find((w) => w.id === targetWorkspaceId)
      : hostWorkspaces(host).find((w) => normalizePath(w.primaryPath) === normalizePath(targetProjectPath));
    const targetPaths = targetWs?.paths.length ? targetWs.paths : [targetProjectPath];
    try {
      await invoke<string>("move_conversation_project", {
        host,
        cascadeId: conv.cascadeId,
        projectPath: targetProjectPath,
        workspaceId: targetWs?.id ?? null,
        workspacePaths: targetPaths,
      });
      if (epochs.get(host) !== epoch) return;
      const nextItems = hostHistory(host).items.map((item) =>
        item.cascadeId === conv.cascadeId ? { ...item, workspacePaths: targetPaths } : item,
      );
      setHistory(hostKey(host), "items", nextItems);
      if (selectedHost() === host && selectedCascade() === conv.cascadeId) {
        const oldKey = makeChatKey(host, selectedPath(), conv.cascadeId);
        const newKey = makeChatKey(host, targetProjectPath, conv.cascadeId);
        if (oldKey !== newKey) {
          migrateBrowserSessionKey(oldKey, newKey);
        }
        batch(() => {
          if (oldKey !== newKey && chats[oldKey]) {
            setChats(newKey, { ...chats[oldKey] });
          }
          selectPath(targetProjectPath);
          if (targetWs) selectWorkspaceId(targetWs.id);
          if (oldKey !== newKey && persistedCascadeId(conv.cascadeId)) {
            setConversationRefresh((r) => r + 1);
          }
        });
      }
      const label = targetWs ? workspaceDisplayName(host, targetWs) : projectAliasFor(host, targetProjectPath) || basename(targetProjectPath);
      showToast(zh.moveConversationProject(label), "success");
      void loadHistory(host, epoch);
    } catch (error) {
      showToast(zh.moveConversationProject2(String(error)), "error");
    }
  }

  async function copyConversationMarkdown(host: string, conv: ConversationSummary) {
    try {
      const md = await invoke<string>("export_conversation_markdown", {
        host,
        cascadeId: conv.cascadeId,
        title: conv.title || null,
        includeTools: true,
      });
      const ok = await copyText(md);
      showToast(ok ? zh.copyConversationMarkdown : zh.copyConversationMarkdown2, ok ? "success" : "error");
    } catch (error) {
      showToast(zh.copyConversationMarkdown3(String(error)), "error");
    }
  }

  async function openOrphanConversation(host: string, cascadeId: string) {
    if (!host || !cascadeId) return;
    const existing = hostHistory(host).items.find((it) => it.cascadeId === cascadeId);
    const conv: ConversationSummary = existing ?? {
      cascadeId,
      title: zh.convTitle2(cascadeId.slice(0, 8)),
      stepCount: 0,
      status: "idle",
      workspaceUris: [],
      workspacePaths: selectedPath() ? [selectedPath()] : [],
      archived: false,
      pinned: false,
    };
    await resumeConversation(host, existing?.workspacePaths[0] ?? selectedPath(), conv);
  }

  async function handleLsRestarted(host: string) {
    if (!host) return;
    clearNativeSuggestionHostState(host);
    const epoch = (epochs.get(host) ?? 0) + 1;
    epochs.set(host, epoch);
    await poll(host, epoch);
    void refreshHostLsMemory(host);
    void refreshHostQuota(host);
    showToast(zh.handleLsRestarted, "success");
  }

  async function probeLocalLsStatus(host: string): Promise<LsStatus | null> {
    const hostObj = hosts().find((h) => h.alias === host);
    if (!hostObj || hostObj.kind !== "local") return null;
    setLocalLsProbing(true);
    setLocalLsProbeError(null);
    try {
      const st = await invoke<LsStatus>("ls_status", { host });
      setLocalLsStatus(st);
      return st;
    } catch (err) {
      setLocalLsProbeError(String(err));
      return null;
    } finally {
      setLocalLsProbing(false);
    }
  }

  async function refreshHostSessionAfterLsSwitch(alias: string) {
    if (!alias) return;
    const key = hostKey(alias);
    const phase = sessions[key]?.phase;
    if (phase && phase !== "offline") {
      const epoch = (epochs.get(alias) ?? 0) + 1;
      epochs.set(alias, epoch);
      await poll(alias, epoch);
      void refreshHostLsMemory(alias);
      void refreshHostQuota(alias);
    } else if (hosts().find((h) => h.alias === alias)?.kind === "local") {
      await probeLocalLsStatus(alias);
    }
  }

  // Host Connection, Conflict & LS Lifecycle
  async function poll(host: string, epoch: number, attempt = 0) {
    if (epochs.get(host) !== epoch) return;
    try {
      const status = await invoke<HostReadiness>("host_status", { host });
      const { phase } = status;
      if (epochs.get(host) !== epoch) return;
      const prevLsVersion = sessions[hostKey(host)]?.languageServerVersion;
      setSessions(hostKey(host), status);
      if (status.languageServerVersion && prevLsVersion && status.languageServerVersion !== prevLsVersion) {
        clearNativeSuggestionHostState(host);
      }
      if (phase === "online") {
        const models = await invoke<Model[]>("model_catalog", { host }).catch(() => {
          throw t.empty.hostReadinessIssue.modelCatalog;
        });
        if (epochs.get(host) === epoch) {
          const existingModel = sessions[hostKey(host)]?.model;
          const preferredModel = settings().defaultModel?.trim();
          const keepModel = models.some((m) => m.id === existingModel)
            ? existingModel
            : preferredModel && models.some((m) => m.id === preferredModel)
              ? preferredModel
              : models[0]?.id;
          setSessions(hostKey(host), { models, model: keepModel, error: undefined, conflict: null });
          void loadHistory(host, epoch);
          void refreshHostQuota(host);
          void refreshHostLsMemory(host);
          if (isSharedDataDirMode(status.dataDirMode)) {
            startConflictWatcher(host, epoch);
          }
          const queued = pendingResume.get(host);
          if (queued) {
            pendingResume.delete(host);
            if (selectedHost() === host && selectedCascade() === queued.conv.cascadeId) {
              void resumeConversation(host, queued.projectPath, queued.conv, false, queued.workspaceId);
            }
          }
        }
      } else if (phase !== "signIn" && attempt < 12) {
        timers.set(host, setTimeout(() => void poll(host, epoch, attempt + 1), 1100));
      } else {
        setSessions(hostKey(host), {
          phase: phase === "authorizing" ? "signIn" : phase,
          error: status.issue ? t.empty.hostReadinessIssue[status.issue] : undefined,
        });
      }
    } catch (error) {
      if (epochs.get(host) === epoch) setSessions(hostKey(host), { error: String(error) });
    }
  }

  async function connect(host: string, options?: { isolated?: boolean }) {
    clearNativeSuggestionHostState(host);
    clearPoll(host);
    lastAutoSyncedUncoveredSig.delete(host);
    const epoch = (epochs.get(host) ?? 0) + 1;
    epochs.set(host, epoch);
    dismissedRuntimeConflict.delete(host);
    const hostObj = hosts().find((h) => h.alias === host);
    if (hostObj?.kind === "local") {
      const lsSt = await probeLocalLsStatus(host);
      if (epochs.get(host) !== epoch) return;
      if (lsSt && needsLocalLsSetup(lsSt)) {
        pendingResume.delete(host);
        setSessions(hostKey(host), {
          phase: "offline",
          filesReady: false,
          error: undefined,
          conflict: null,
          runtimeConflict: null,
        });
        if (view() === "settings") {
          showToast("请先为本机准备内核版本后再连接", "info");
        }
        return;
      }
    }
    setSessions(hostKey(host), {
      phase: "connecting",
      filesReady: false,
      error: undefined,
      conflict: null,
      runtimeConflict: null,
      models: undefined,
      model: undefined,
      dataDirMode: undefined,
      appDataDir: undefined,
      lsProxy: undefined,
      languageServerVersion: undefined,
      languageServerUpdate: null,
    });
    try {
      await runWithHostKeyRetry(() => invoke("connect", { host, isolated: options?.isolated ?? false }));
      if (epochs.get(host) === epoch) await poll(host, epoch);
    } catch (error) {
      if (epochs.get(host) === epoch) {
        pendingResume.delete(host);
        const conflict = parseOfficialConflictError(error);
        if (conflict) {
          setSessions(hostKey(host), { phase: "offline", conflict, error: undefined });
        } else if (hostObj?.kind === "local" && isLocalLsMissingError(error)) {
          setSessions(hostKey(host), { phase: "offline", conflict: null, error: undefined });
          void probeLocalLsStatus(host);
        } else if (isSshAuthCancelledError(error)) {
          setSessions(hostKey(host), { phase: "offline", conflict: null, error: undefined });
          showToast(String(error), "info");
        } else {
          setSessions(hostKey(host), { phase: "offline", conflict: null, error: String(error) });
        }
      }
    }
  }

  async function stopOfficialConflictAndConnect(host: string, conflict: OfficialConflict) {
    if (!conflict.canStopProcess || !conflict.pid) return;
    const hostLabel = hosts().find((h) => h.alias === host)?.label ?? host;
    const confirmed = await askConfirm({
      title: zh.confirmedTitle3,
      message: zh.confirmedMessage3(hostLabel, conflict.process, conflict.pid),
      confirmLabel: zh.confirmedConfirmLabel3,
      tone: "warn",
    });
    if (!confirmed) return;
    setStoppingConflictHost(host);
    setSessions(hostKey(host), "error", undefined);
    try {
      await invoke("stop_official_conflict", { host, pid: conflict.pid });
      setSessions(hostKey(host), "conflict", null);
      await connect(host);
    } catch (error) {
      setSessions(hostKey(host), "error", zh.stopOfficialConflictAndConnect(String(error)));
    } finally {
      setStoppingConflictHost((prev) => (prev === host ? "" : prev));
    }
  }

  async function setHostDataDirMode(host: string, mode: DataDirMode | "default", connectNow = false) {
    const currentSettings = settings();
    const nextMap: Record<string, DataDirMode> = { ...(currentSettings.hostDataDirModes ?? {}) };
    if (mode === "default") {
      delete nextMap[host];
    } else {
      nextMap[host] = mode;
    }
    const saved = await invoke<AppSettings>("save_app_settings", {
      settings: normalizeAppSettings({ ...currentSettings, hostDataDirModes: nextMap }),
    });
    setSettings(normalizeAppSettings(saved));
    if (connectNow) {
      setSessions(hostKey(host), "conflict", null);
      await connect(host);
    }
  }

  async function setHostLsProxy(host: string, config: LsProxyConfig) {
    const currentSettings = settings();
    const nextMap: Record<string, LsProxyConfig> = { ...(currentSettings.hostLsProxies ?? {}) };
    if (config.mode === "system" && !config.url?.trim() && !config.noProxy?.trim()) {
      delete nextMap[host];
    } else {
      nextMap[host] = config;
    }
    const saved = await invoke<AppSettings>("save_app_settings", {
      settings: normalizeAppSettings({ ...currentSettings, hostLsProxies: nextMap }),
    });
    setSettings(normalizeAppSettings(saved));
  }

  async function upgradeLanguageServer(host: string) {
    const key = hostKey(host);
    const currentVer = sessions[key]?.languageServerVersion;
    const next = sessions[key]?.languageServerUpdate;
    const label = hosts().find((h) => h.alias === host)?.label ?? host;
    if (!currentVer || !next || sessions[key].upgrading) return;
    const confirmed = await askConfirm({
      title: serverUpdate.confirmTitle,
      message: serverUpdate.confirm(label, currentVer, next),
      confirmLabel: serverUpdate.confirmAction,
      tone: "default",
    });
    if (!confirmed || sessions[key]?.upgrading) return;
    clearPoll(host);
    const epoch = (epochs.get(host) ?? 0) + 1;
    epochs.set(host, epoch);
    setSessions(key, { phase: "connecting", filesReady: false, upgrading: true, error: undefined });
    try {
      await runWithHostKeyRetry(() => invoke("upgrade_language_server", { host }));
      if (epochs.get(host) !== epoch) return;
      clearNativeSuggestionHostState(host);
      resetHostChats(host);
      if (selectedHost() === host) {
        selectCascade(selectedPath() ? ensureTempCascade(host, selectedPath(), false) : "");
      }
      await poll(host, epoch);
    } catch (error) {
      if (epochs.get(host) !== epoch) return;
      await connect(host);
      if (epochs.get(host) === epoch + 1) {
        setSessions(key, "error", `${serverUpdate.failed}：${String(error)}`);
      }
    } finally {
      if (epochs.get(host) === epoch || epochs.get(host) === epoch + 1) {
        setSessions(key, "upgrading", false);
      }
    }
  }

  async function disconnect(host: string) {
    clearPoll(host);
    epochs.set(host, (epochs.get(host) ?? 0) + 1);
    try {
      await invoke("disconnect", { host });
      finishDisconnect(host);
    } catch (error) {
      setSessions(hostKey(host), "error", String(error));
    }
  }

  async function login(action: "open_login" | "submit_login") {
    const host = selectedHost();
    const epoch = epochs.get(host);
    setSessions(hostKey(host), "error", undefined);
    try {
      await invoke(action, action === "submit_login" ? { host, callback: callback() } : { host });
      if (action === "submit_login" && epochs.get(host) === epoch) {
        if (selectedHost() === host) setCallback("");
        await poll(host, epoch!);
      }
    } catch (error) {
      if (epochs.get(host) === epoch) setSessions(hostKey(host), "error", String(error));
    }
  }

  function openAccountLogin(alias: string) {
    if (!alias) return;
    if (sessions[hostKey(alias)]?.phase !== "online") {
      showToast("请先连接该主机后再登录账号", "info");
      return;
    }
    setAccountAuthModalHost(alias);
  }

  async function handleAccountSignedIn(alias: string, notify = true) {
    if (!alias) return;
    await refreshHostQuota(alias);
    try {
      const models = await invoke<Model[]>("model_catalog", { host: alias });
      if (models.length > 0) {
        setSessions(hostKey(alias), "models", models);
      }
    } catch {
      // Model list may still be warming up
    }
    void loadHistory(alias, epochs.get(alias), true);
    if (notify) {
      showToast("Google 账号登录成功", "success");
    }
  }

  async function logoutHostAccount(alias: string) {
    if (!alias || accountBusyHost()) return;
    const hostLabel = hosts().find((h) => h.alias === alias)?.label ?? alias;
    const q = quotaByHost[hostKey(alias)];
    const acctDesc = q?.email || q?.accountName || "当前账号";
    const confirmed = await askConfirm({
      title: "确认退出登录",
      message: `将退出「${hostLabel}」上已登录的 ${acctDesc}。退出后不会删除本地会话记录，可随时重新登录或切换其他账号。`,
      confirmLabel: "确认登出",
      cancelLabel: "取消",
      tone: "warn",
    });
    if (!confirmed) return;

    setAccountBusyHost(alias);
    try {
      await invoke("logout_account", { host: alias });
      sharedQuotaTracker.recordLogout(alias);
      setQuotaByHost(hostKey(alias), null);
      quotaLastSyncedAt.delete(hostKey(alias));
      setSessions(hostKey(alias), "models", []);
      showToast("已退出登录，可随时重新登录或切换账号", "success");
    } catch (err) {
      showToast(`退出登录失败：${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setAccountBusyHost(null);
    }
  }

  function showAdd(host: string, initialPath = "") {
    const hostObj = hosts().find((h) => h.alias === host);
    if (!hostObj) return;
    dialogTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    setWorkspaceModal({ kind: "create", host: hostObj, initialPath });
  }

  function openManageWorkspaceModal(host: string, project: SidebarProjectItem | Workspace, focusAddDir = false) {
    const hostObj = hosts().find((h) => h.alias === host);
    if (!hostObj) return;
    const wsId = "primaryPath" in project ? project.id : project.id;
    const wsPath = "primaryPath" in project ? project.primaryPath : project.path;
    const resolved =
      (wsId ? hostWorkspaces(host).find((w) => w.id === wsId) : undefined) ??
      hostWorkspaces(host).find((w) => normalizePath(w.primaryPath) === normalizePath(wsPath));
    if (!resolved) return;
    dialogTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    setWorkspaceModal({ kind: "manage", host: hostObj, workspace: resolved, focusAddDir });
  }

  function closeWorkspaceModal() {
    const trigger = dialogTrigger;
    setWorkspaceModal(null);
    queueMicrotask(() => (trigger?.isConnected ? trigger : openProjectButton)?.focus());
  }
  // File Opening, Citation, Diff Navigation & Context Menu
  function openFileInEditor(info: {
    path: string;
    rootPath?: string;
    startLine?: number;
    endLine?: number;
    column?: number;
    directory?: boolean;
    searchMatch?: { literal?: string };
  }) {
    const host = selectedHost();
    const project = selectedPath();
    if (!host || !project || !isConfiguredProject()) {
      void copyText(info.path);
      showToast(zh.openFileAtLine);
      return;
    }
    setWorkbenches((items) =>
      items.some((item) => item.host === host && item.project === project) ? items : [...items, { host, project }],
    );
    setView("workspace");
    selectPanel("Files");
    setOpenFileRequest({
      host,
      project,
      rootPath: info.rootPath,
      path: info.path,
      startLine: info.startLine,
      endLine: info.endLine,
      column: info.column,
      directory: info.directory,
      searchMatch: info.searchMatch,
      nonce: ++openFileNonce,
    });
    if (info.directory) return;
    const scopeKey = makeProjectScopeKey(host, project);
    const recentPath = formatWorkspaceDisplayPath(activeWorkspacePaths(), info.path, info.rootPath);
    setRecentFilesByProject(scopeKey, (prev) => {
      const next = [recentPath, ...(prev ?? []).filter((p) => p !== recentPath)];
      return next.slice(0, 20);
    });
  }

  function resolvePreviewTargetPath(info: { path: string; rootPath?: string }): string {
    const resolved =
      !isBrainArtifactPath(info.path) && activeWorkspacePaths().length > 1
        ? resolveWorkspaceTargetPath(activeWorkspacePaths(), info.path, info.rootPath)
        : null;
    return resolved
      ? resolveFullPath(resolved.rootPath, resolved.relativePath)
      : info.rootPath
        ? resolveFullPath(info.rootPath, info.path)
        : info.path;
  }

  function openFileAtLine(info: {
    path: string;
    rootPath?: string;
    startLine?: number;
    endLine?: number;
    column?: number;
    searchMatch?: { literal?: string };
  }) {
    const host = selectedHost();
    const project = selectedPath();
    if (
      host &&
      (isBrainArtifactPath(info.path) ||
        (Boolean(project) &&
          (isImageFilePath(info.path) || (isHtmlFilePath(info.path) && !info.startLine))))
    ) {
      openInPreviewPane(resolvePreviewTargetPath(info));
      return;
    }
    openFileInEditor(info);
  }

  let citationOpenIntent = 0;
  async function openComposerFileCitation(citation: string, isEditorCurrent: () => boolean) {
    const host = selectedHost();
    const project = selectedPath();
    const roots = activeWorkspacePaths();
    const scope = chatKey();
    const fileIntent = openFileNonce;
    const intent = ++citationOpenIntent;
    const isCurrent = () => intent === citationOpenIntent && fileIntent === openFileNonce &&
      chatKey() === scope && isEditorCurrent();
    const unusable = () => {
      if (isCurrent()) showToast(zh.composerReferenceUnavailable(citation), "error");
    };
    if (!host || !project || !canBrowse()) {
      unusable();
      return;
    }
    const raw = extractCitationDisplayPath(citation);
    const location = parseFileLocation(raw);
    if (raw.startsWith("//") || raw.includes("://")) {
      unusable();
      return;
    }
    const directResolved = resolveWorkspaceTargetPath(roots, raw);
    const locResolved = resolveWorkspaceTargetPath(roots, location.path);
    const targetRoot = locResolved?.rootPath ?? directResolved?.rootPath ?? project;
    const relative = locResolved?.relativePath ?? toProjectRelativePath(targetRoot, location.path);
    const direct = directResolved?.rootPath === targetRoot ? directResolved.relativePath : toProjectRelativePath(targetRoot, raw);
    if (!relative) {
      unusable();
      return;
    }
    const { dir, name } = splitFilePath(relative);
    try {
      const entries = await invoke<{ name: string; directory: boolean }[]>("list_project_dir", { host, project: targetRoot, path: dir });
      if (!isCurrent() || !canBrowse()) return;
      // A real filename ending in #L12 takes priority over citation syntax.
      const exact = direct && direct !== relative ? entries.find((item) => item.name === splitFilePath(direct).name) : undefined;
      const entry = exact || entries.find((item) => item.name === name);
      if (!entry) {
        unusable();
        return;
      }
      openFileInEditor({
        path: exact && direct ? direct : relative,
        rootPath: targetRoot,
        directory: entry.directory,
        ...(!exact && !entry.directory ? { startLine: location.startLine, endLine: location.endLine, column: location.column } : {}),
      });
    } catch {
      unusable();
    }
  }

  function appendCitationToDraft(citation: string) {
    appendComposerParts([{ kind: "file", id: makeUid("file-tag"), text: citation }]);
  }

  function appendComposerParts(parts: readonly DraftPart[], quotes: readonly ComposerQuoteAttachment[] = [], pastes: readonly PastedTextCapsule[] = []) {
    if (!parts.length) return;
    const key = chatKey();
    const result = nativeComposerDrop?.append(key, parts, quotes, pastes);
    if (result === "applied") return;
    if (result === "busy") {
      showToast(zh.composerFinishEditingBeforeInsert, "info");
      return;
    }
    const draft = readComposerDraft(key);
    const ordered = appendDraftParts(draft.ordered, draft.rawText, parts);
    writeComposerDraft(key, {
      ...draft, ordered, rawText: orderedDraftText(ordered),
      quotes: [...draft.quotes, ...quotes], pastedBlocks: [...draft.pastedBlocks, ...pastes],
    });
    queueMicrotask(() => { if (chatKey() === key) composerInputRef?.focus(); });
  }

  function appendCodeSelections(snippets: readonly ProjectCodeSelection[]) {
    const before = composerPastes[chatKey()]?.length ?? 0;
    const pastes = snippets.map((snippet, offset): PastedTextCapsule => ({
      id: makeUid("code-selection"), index: before + offset + 1,
      label: `${snippet.path}:${snippet.startLine}:${snippet.startColumn}–${snippet.endLine}:${snippet.endColumn}${snippet.unsaved ? zh.unsavedCodeCitation : ""}`,
      text: snippet.text, code: true,
      charCount: snippet.text.length, lineCount: snippet.text.split(/\r?\n/).length,
    }));
    appendComposerParts(pastes.map((paste) => ({ kind: "paste", id: paste.id, text: paste.label! })), [], pastes);
  }

  function appendBrowserDebugCitation(citation: BrowserDebugCitation) {
    const before = composerPastes[chatKey()]?.length ?? 0;
    const paste: PastedTextCapsule = {
      id: makeUid("browser-debug"),
      index: before + 1,
      label: citation.label,
      text: citation.markdownBody,
      code: true,
      charCount: citation.markdownBody.length,
      lineCount: citation.markdownBody.split(/\r?\n/).length,
    };
    appendComposerParts([{ kind: "paste", id: paste.id, text: paste.label! }], [], [paste]);
    if (isCompactRail() && workspaceMode() === "agent" && inspector()) {
      showToast(citation.label, "success", {
        label: ui("backToChat"),
        run: () => setInspector(false),
      });
    }
  }

  function openFileLinkMenu(info: FileLinkInfo, event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    setFileMenuState({
      anchor: { x: event.clientX, y: event.clientY },
      info,
    });
  }

  const fileMenuItems = createMemo<ContextMenuEntry[]>(() => {
    const state = fileMenuState();
    if (!state) return [];
    const { info } = state;
    const host = selectedHost();
    const fullPath = resolveFullPath(selectedPath(), info.path);
    const citation = info.startLine
      ? info.endLine && info.endLine !== info.startLine
        ? `@${info.path}#L${info.startLine}-L${info.endLine}`
        : `@${info.path}#L${info.startLine}`
      : `@${info.path}`;

    return [
      {
        id: "open-monaco",
        label: zh.fileMenuItemsLabel,
        icon: <Code2 size={14} />,
        disabled: !isConfiguredProject(),
        onSelect: () => openFileAtLine(info),
      },
      {
        id: "open-external",
        label: commonText.openInExternalEditor,
        icon: <ExternalLink size={14} />,
        disabled: !host,
        onSelect: () => void openInExternalEditor(host, fullPath, info.startLine),
      },
      {
        id: "reveal-explorer",
        label: commonText.revealInFileManager,
        icon: <FolderOpen size={14} />,
        disabled: !host,
        onSelect: () => void revealInExplorer(host, fullPath),
      },
      { type: "divider", id: "div-1" },
      {
        id: "copy-path",
        label: zh.fileMenuItemsLabel4,
        icon: <Copy size={14} />,
        onSelect: () => {
          void copyText(fullPath).then((ok) => {
            if (ok) showToast(zh.fileMenuItems, "success");
          });
        },
      },
      {
        id: "cite-composer",
        label: zh.fileMenuItemsLabel5,
        icon: <MessageSquare size={14} />,
        onSelect: () => appendCitationToDraft(citation),
      },
    ];
  });

  function openGitDiffInReview(diff: GitFileDiff & { staged: boolean; rootPath?: string }) {
    const host = selectedHost();
    const project = selectedPath();
    if (!host || !project) return;
    const targetRoot = diff.rootPath || project;
    const fullPath = resolveFullPath(targetRoot, diff.path);
    const uri = `git://${diff.staged ? "staged" : "working"}/${fullPath}`;
    setGitDiffPreview({
      host,
      project,
      item: {
        uri,
        path: fullPath,
        originalContent: diff.originalContent,
        modifiedContent: diff.modifiedContent,
        additions: diff.additions,
        deletions: diff.deletions,
      },
    });
    setSelectedDiffPath(fullPath);
    openGitPanel("changes");
  }

  function draftCommitMessageInComposer(diffSummary: string): string {
    const prompt = zh.prompt(diffSummary);
    const key = chatKey();
    writeComposerDraft(key, updateDraftText(readComposerDraft(key), prompt, "replace"));
    setView("workspace");
    queueMicrotask(() => composerInputRef?.focus());
    showToast(zh.draftCommitMessageInComposer, "info");
    return "";
  }

  // Goal (/goal) & Side Thread (/btw) Helpers
  const currentGoalStorageKey = createMemo(() =>
    goalStorageKey(selectedHost(), selectedPath(), selectedCascade()),
  );

  const currentGoal = createMemo<GoalState | null>(() => {
    void goalVersion();
    const host = selectedHost();
    if (!host) return null;
    return readStoredGoal(currentGoalStorageKey());
  });

  function updateCurrentGoal(next: GoalState | null) {
    writeStoredGoal(currentGoalStorageKey(), next);
    setGoalVersion((v) => v + 1);
  }

  function migrateGoalAndSideState(host: string, project: string, fromCascade: string, toCascade: string) {
    if (fromCascade === toCascade || !toCascade) return;
    migrateConversationApproval(host, fromCascade, toCascade);
    const fromGoalKey = goalStorageKey(host, project, fromCascade);
    const toGoalKey = goalStorageKey(host, project, toCascade);
    const existingGoal = readStoredGoal(fromGoalKey);
    if (existingGoal) {
      writeStoredGoal(toGoalKey, existingGoal);
      writeStoredGoal(fromGoalKey, null);
      setGoalVersion((v) => v + 1);
    }

    const fromChatKey = makeChatKey(host, project, fromCascade);
    const toChatKey = makeChatKey(host, project, toCascade);
    migrateBrowserSessionKey(fromChatKey, toChatKey);
    const pendingDraft = readComposerDraft(fromChatKey);
    if (hasComposerDraftContent(pendingDraft) && !hasComposerDraftContent(readComposerDraft(toChatKey))) {
      writeComposerDraft(toChatKey, pendingDraft);
      writeComposerDraft(fromChatKey, { rawText: "", images: [], quotes: [], pastedBlocks: [] });
    }
    const queued = queues[fromChatKey];
    if (queued?.length) {
      const edit = queuedEdit();
      if (edit?.key === fromChatKey && queued.some((item) => item.id === edit.id)) {
        setQueuedEdit({ ...edit, key: toChatKey });
      }
      setQueues(toChatKey, [...(queues[toChatKey] ?? []), ...queued]);
      setQueues(fromChatKey, []);
    }

    const failed = failedComposerDrafts[fromChatKey];
    if (failed?.length) {
      setFailedComposerDrafts(toChatKey, [...(failedComposerDrafts[toChatKey] ?? []), ...failed]);
      setFailedComposerDrafts(fromChatKey, undefined);
    }

    const existingBtw = btwThreads[fromChatKey];
    if (existingBtw?.length) {
      const migrated = existingBtw.map((th) => ({ ...th, parentCascadeId: toCascade }));
      setBtwThreads(toChatKey, migrated);
      setBtwThreads(fromChatKey, []);
      void persistBtwThreads(toCascade, migrated);
    }
  }

  async function persistBtwThreads(parentCascadeId: string, threads: readonly ManagedBtwThread[]) {
    if (!parentCascadeId) return;
    try {
      await invoke("save_btw_threads", {
        cascadeId: parentCascadeId,
        threads: managedBtwThreadsToRust(threads),
      });
    } catch {
      // Non-fatal persistence error
    }
  }

  function formatQuotedBlock(rawText: string): string {
    const cleaned = extractNextButtons(rawText).body.trim();
    if (!cleaned) return "";
    return cleaned
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n");
  }

  function quoteTextToComposer(rawText: string, preserve = false) {
    const cleaned = preserve ? rawText : extractNextButtons(rawText).body.trim();
    if (!cleaned.trim()) return;
    const key = chatKey();
    const existingQuotes = [...(composerQuotes[key] ?? [])];
    const nextIndex = existingQuotes.length + 1;
    const newQuote: ComposerQuoteAttachment = {
      id: makeUid("quote"),
      index: nextIndex,
      text: cleaned,
    };
    appendComposerParts([{ kind: "quote", id: newQuote.id, text: `[Quote #${nextIndex}]` }], [newQuote]);
  }

  function openBtwCard(quotedContext?: string) {
    const key = chatKey();
    const parentCascadeId = activePersistedCascade();
    const trimmedQuote = quotedContext ? extractNextButtons(quotedContext).body.trim() : "";
    const currentList = [...(btwThreads[key] ?? [])];

    if (!trimmedQuote) {
      const existingEmpty = currentList.find((th) => th.turns.length === 0 && !th.quotedContext);
      if (existingEmpty) {
        setBtwThreads(
          key,
          currentList.map((th) => (th.id === existingEmpty.id ? { ...th, collapsed: false } : th)),
        );
        resumeReadingBottom();
        requestAnimationFrame(() => {
          const input = messageListEl()?.querySelector<HTMLInputElement>(".btw-input");
          input?.focus();
        });
        return;
      }
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const created: ManagedBtwThread = {
      id: makeUid("btw-thread"),
      title: trimmedQuote ? trimmedQuote.replace(/\s+/g, " ").slice(0, 48) : zh.created,
      turns: [],
      createdAt: now,
      parentCascadeId,
      sideCascadeId: null,
      collapsed: false,
      quotedContext: trimmedQuote || undefined,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };
    setBtwThreads(key, [...currentList, created]);
    resumeReadingBottom();
  }

  async function askBtwQuestion(question: string, existingThreadId?: string): Promise<boolean> {
    const trimmed = question.trim();
    if (!trimmed) return false;
    const host = selectedHost();
    const project = selectedPath();
    const scopeCascadeId = selectedCascade();
    const parentCascadeId = persistedCascadeId(scopeCascadeId);
    const key = makeChatKey(host, project, scopeCascadeId);
    const model = session().model;
    const epoch = epochs.get(host);

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const turnId = makeUid("btw-turn");
    const newTurn: BtwTurn = {
      id: turnId,
      question: trimmed,
      answer: "",
      streaming: Boolean(model && session().phase === "online"),
      error: !model || session().phase !== "online" ? zh.newTurn : undefined,
      createdAt: now,
    };

    const currentList = [...(btwThreads[key] ?? [])];
    let threadId = existingThreadId;
    let targetIdx = threadId ? currentList.findIndex((th) => th.id === threadId) : -1;

    if (targetIdx < 0) {
      threadId = makeUid("btw-thread");
      const created: ManagedBtwThread = {
        id: threadId,
        title: trimmed.slice(0, 60),
        turns: [newTurn],
        createdAt: now,
        parentCascadeId,
        sideCascadeId: null,
        collapsed: false,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      };
      currentList.push(created);
      targetIdx = currentList.length - 1;
    } else {
      const existing = currentList[targetIdx];
      currentList[targetIdx] = {
        ...existing,
        title:
          existing.turns.length === 0 && (!existing.title || existing.title === zh.created)
            ? trimmed.slice(0, 60)
            : existing.title,
        collapsed: false,
        updatedAtIso: nowIso,
        turns: [...existing.turns, newTurn],
      };
    }

    const targetThread = currentList[targetIdx];
    const userQuestionBody =
      targetThread.turns.length === 1 && targetThread.quotedContext?.trim()
        ? `${formatQuotedBlock(targetThread.quotedContext)}\n\n${trimmed}`
        : trimmed;
    const btwGuardHeader =
      "[旁路追问 /btw 模式 - 严格只读]\n" +
      "你当前处于从主对话临时分叉出的旁路提问中，主对话仍在独立执行。请严格遵守：\n" +
      "1. 只回答下方这一个具体问题，回答保持简短直接；\n" +
      "2. 严禁接管或继续执行主对话中任何未完成的任务、计划、编译、测试、打包或 git 提交/推送；\n" +
      "3. 严禁修改、创建或删除任何文件，严禁运行任何写入/构建/提交命令；如需核对代码，仅做最少量的只读读取。\n\n" +
      "用户旁路问题：\n";
    const promptForLs = `${btwGuardHeader}${userQuestionBody}`;

    setBtwThreads(key, currentList);
    resumeReadingBottom();

    if (!model || session().phase !== "online") {
      if (parentCascadeId) void persistBtwThreads(parentCascadeId, currentList);
      return false;
    }

    btwCancelledTurns.delete(turnId);

    const updateTurn = (patch: Partial<BtwTurn>, sideCascadeId?: string) => {
      setBtwThreads(key, (prev) =>
        (prev ?? []).map((th) => {
          if (th.id !== threadId) return th;
          return {
            ...th,
            sideCascadeId: sideCascadeId ?? th.sideCascadeId,
            updatedAtIso: new Date().toISOString(),
            turns: th.turns.map((turn) => (turn.id === turnId ? { ...turn, ...patch } : turn)),
          };
        }),
      );
    };

    let sideCascadeId = currentList[targetIdx].sideCascadeId ?? null;
    if (!sideCascadeId && parentCascadeId) {
      try {
        const forked = await invoke<ForkResult>("fork_conversation", {
          host,
          cascadeId: parentCascadeId,
          stepIndex: null,
        });
        sideCascadeId = forked.cascadeId;
        updateTurn({}, sideCascadeId);
        // Persist immediately so list_conversations hides this side fork before any refresh fires.
        void persistBtwThreads(parentCascadeId, btwThreads[key] ?? []);
      } catch {
        // Fallback to a fresh side cascade in the same project
        sideCascadeId = null;
      }
    }

    if (btwCancelledTurns.has(turnId)) {
      btwCancelledTurns.delete(turnId);
      const stillPresent = (btwThreads[key] ?? []).some((th) => th.id === threadId);
      if (stillPresent) {
        updateTurn({ streaming: false, error: zh.askBtwQuestionError });
      } else if (sideCascadeId) {
        void cleanupBtwSideCascades(host, [sideCascadeId]);
      }
      if (parentCascadeId) void persistBtwThreads(parentCascadeId, btwThreads[key] ?? []);
      return false;
    }

    let cancelled = false;
    const channel = new Channel<ChatEvent>();
    channel.onmessage = (event) => {
      if (epochs.get(host) !== epoch) return;
      if (event.type === "started" && event.cascadeId) {
        const changed = sideCascadeId !== event.cascadeId;
        sideCascadeId = event.cascadeId;
        updateTurn({}, event.cascadeId);
        if (changed && parentCascadeId) {
          void persistBtwThreads(parentCascadeId, btwThreads[key] ?? []);
        }
        if (btwCancelledTurns.has(turnId)) {
          void invoke("cancel_chat", { host, project: "", cascadeId: event.cascadeId }).catch(() => {});
        }
      } else if (event.type === "reply") {
        if (!btwCancelledTurns.has(turnId)) {
          updateTurn({ answer: event.text, streaming: true });
        }
      } else if (event.type === "cancelled") {
        cancelled = true;
        updateTurn({ streaming: false, error: zh.askBtwQuestionError });
      }
    };

    try {
      const returnedId = await invoke<string>("send_message", {
        host,
        project: sideCascadeId ? "" : project,
        model,
        text: promptForLs,
        cascadeId: sideCascadeId,
        images: null,
        effort: "low",
        ephemeral: true,
        workspaceId: sideCascadeId ? null : activeWorkspace()?.id ?? null,
        workspacePaths: sideCascadeId ? null : activeWorkspacePaths(),
        onUpdate: channel,
      });
      if (epochs.get(host) !== epoch) return false;
      const cancelledByUser = btwCancelledTurns.delete(turnId);
      updateTurn({ streaming: false }, returnedId || sideCascadeId || undefined);
      return !cancelled && !cancelledByUser;
    } catch (error) {
      if (epochs.get(host) !== epoch) return false;
      const wasCancelled = btwCancelledTurns.delete(turnId);
      updateTurn({
        streaming: false,
        error: wasCancelled ? zh.askBtwQuestionError : String(error),
      });
      return false;
    } finally {
      const latestThreads = btwThreads[key] ?? [];
      if (parentCascadeId) {
        void persistBtwThreads(parentCascadeId, latestThreads);
      }
    }
  }

  async function stopBtwThread(threadId?: string) {
    const key = chatKey();
    const host = selectedHost();
    const list = btwThreads[key] ?? [];
    const targets = threadId ? list.filter((th) => th.id === threadId) : list;
    if (targets.length === 0) return;

    for (const th of targets) {
      for (const turn of th.turns) {
        if (turn.streaming) {
          btwCancelledTurns.add(turn.id);
        }
      }
    }

    setBtwThreads(key, (prev) =>
      (prev ?? []).map((th) => {
        if (threadId && th.id !== threadId) return th;
        return {
          ...th,
          turns: th.turns.map((turn) =>
            turn.streaming ? { ...turn, streaming: false, error: turn.error || zh.askBtwQuestionError } : turn,
          ),
        };
      }),
    );

    if (host) {
      for (const th of targets) {
        if (th.sideCascadeId) {
          await invoke("cancel_chat", {
            host,
            project: "",
            cascadeId: th.sideCascadeId,
          }).catch(() => {});
        }
      }
    }

    const parentCascadeId = activePersistedCascade();
    if (parentCascadeId) void persistBtwThreads(parentCascadeId, btwThreads[key] ?? []);
  }

  async function cleanupBtwSideCascades(host: string, sideIds: readonly string[]) {
    const unique = [...new Set(sideIds.map((id) => id.trim()).filter(Boolean))];
    if (!host || unique.length === 0) return;

    const currentItems = hostHistory(host).items;
    if (currentItems.some((item) => unique.includes(item.cascadeId))) {
      setHistory(
        hostKey(host),
        "items",
        currentItems.filter((item) => !unique.includes(item.cascadeId)),
      );
    }

    for (const sideId of unique) {
      await invoke("cancel_chat", { host, project: "", cascadeId: sideId }).catch(() => {});
      try {
        await invoke("delete_conversation", { host, cascadeId: sideId });
      } catch {
        // Stream lock may still be unwinding after cancel; retry once shortly.
        await new Promise((resolve) => setTimeout(resolve, 650));
        await invoke("delete_conversation", { host, cascadeId: sideId }).catch(() => {});
      }
    }
  }

  function deleteBtwThread(threadId?: string) {
    const key = chatKey();
    const host = selectedHost();
    const parentCascadeId = activePersistedCascade();
    const prevList = btwThreads[key] ?? [];
    const removed = threadId ? prevList.filter((th) => th.id === threadId) : prevList;
    const removedSideIds = removed
      .map((th) => th.sideCascadeId ?? "")
      .filter((id) => id && id !== parentCascadeId);
    const next = threadId ? prevList.filter((th) => th.id !== threadId) : [];

    void stopBtwThread(threadId);
    setBtwThreads(key, next);
    if (parentCascadeId) void persistBtwThreads(parentCascadeId, next);
    if (removedSideIds.length > 0) {
      void cleanupBtwSideCascades(host, removedSideIds);
    }
  }

  function deleteBtwTurn(turnId: string, threadId?: string) {
    const key = chatKey();
    const host = selectedHost();
    const parentCascadeId = activePersistedCascade();
    const prevList = btwThreads[key] ?? [];
    const updated = prevList.map((th) => {
      if (threadId && th.id !== threadId) return th;
      return { ...th, turns: th.turns.filter((tItem) => tItem.id !== turnId) };
    });
    const emptiedSideIds = updated
      .filter((th) => th.turns.length === 0)
      .map((th) => th.sideCascadeId ?? "")
      .filter((id) => id && id !== parentCascadeId);
    const next = updated.filter((th) => th.turns.length > 0);
    setBtwThreads(key, next);
    if (parentCascadeId) void persistBtwThreads(parentCascadeId, next);
    if (emptiedSideIds.length > 0) {
      void cleanupBtwSideCascades(host, emptiedSideIds);
    }
  }

  const currentConversationLocation = () => ({ host: selectedHost(), project: selectedPath(), cascade: selectedCascade() });
  const [conversationNavigation, setConversationNavigation] = createSignal<{ locations: ConversationLocation[]; index: number }>({
    locations: [], index: -1,
  });
  function isTextNavigationTarget(target: EventTarget | null) {
    return target instanceof Element &&
      Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .monaco-editor, .xterm, .ag-browser-stage'));
  }
  function isConversationNavigationTarget(target: EventTarget | null) {
    return view() === "workspace" && !globalSearchOpen() && !quickOpenVisible() &&
      !isTextNavigationTarget(target) && !(target instanceof Element && target.closest('[role="dialog"]'));
  }
  function navigateConversation(direction: -1 | 1) {
    const { locations, index } = conversationNavigation();
    const next = locations[index + direction];
    if (!next || view() !== "workspace") return false;
    const updated = locations.slice();
    updated[index] = currentConversationLocation();
    setConversationNavigation({ locations: updated, index: index + direction });
    const conv = hostHistory(next.host).items.find((item) => item.cascadeId === next.cascade);
    if (conv) void resumeConversation(next.host, next.project, conv, false);
    else showConversationLocation(next);
    return true;
  }

  const readingPositions = new Map<string, ReadingPosition>();
  const readingTail = new Map<string, ReturnType<typeof readingTailStamp>>();
  const [readingFolds, setReadingFolds] = createStore<Record<string, Record<string, boolean> | undefined>>({});
  const [readingPaused, setReadingPaused] = createSignal(false);
  const [readingDistToBottom, setReadingDistToBottom] = createSignal(0);
  const [newReadingActivity, setNewReadingActivity] = createSignal(false);
  const [messageContentEl, setMessageContentEl] = createSignal<HTMLDivElement>();
  const [virtualListEl, setVirtualListEl] = createSignal<HTMLDivElement>();
  const [pendingGlobalHit, setPendingGlobalHit] = createSignal<{ key: string; hit: ConversationBodyHit }>();
  const [expandedGlobalHit, setExpandedGlobalHit] = createSignal<{ key: string; id: string }>();
  let highlightedGlobalRow: HTMLElement | undefined;
  const readingIds = createMemo(() => messageReadingIds(chat()?.messages ?? []));
  const virtualKeys = createMemo(() => stableVirtualMessageKeys(chat()?.messages ?? []));
  const readingKeyFor = (host: string, project: string, cascade: string) =>
    makeChatKey(host, persistedCascadeId(cascade) ? "" : project, cascade);
  const readingKey = () => readingKeyFor(selectedHost(), selectedPath(), selectedCascade());
  let activeReadingKey = "";
  let scrollFrame = 0;
  let lastReadingViewport: ReadingViewport = { top: 0, max: 0 };
  let explicitReadingId: string | undefined;
  let lastUserScrollInputAt = 0;
  let pointerActiveInConversation = false;
  const USER_SCROLL_INPUT_WINDOW_MS = 800;
  const markUserScrollInput = () => {
    lastUserScrollInputAt = performance.now();
  };
  const hasRecentUserScrollInput = () =>
    pointerActiveInConversation ||
    (lastUserScrollInputAt > 0 && performance.now() - lastUserScrollInputAt <= USER_SCROLL_INPUT_WINDOW_MS);

  // Phase 5: Virtualized conversation feed + single-observer FLIP height motion + cross-row long selection
  const EMPTY_PINNED_TURNS: ReadonlySet<number> = new Set();
  const virtualFeed = createVirtualFeedState({ paddingStart: 0, paddingEnd: 0, gap: 0 });
  const [virtualScrollTop, setVirtualScrollTop] = createSignal(0);
  const [virtualViewportHeight, setVirtualViewportHeight] = createSignal(640);
  const [virtualContainerWidth, setVirtualContainerWidth] = createSignal(760);
  const [virtualLayoutVersion, setVirtualLayoutVersion] = createSignal(0);
  const [pinnedSelectionTurns, setPinnedSelectionTurns] = createSignal<ReadonlySet<number>>(EMPTY_PINNED_TURNS);
  const [activeFindTurnIndex, setActiveFindTurnIndex] = createSignal<number | null>(null);
  const [pinnedGlobalHitIndex, setPinnedGlobalHitIndex] = createSignal<number | null>(null);
  const [editingTurnIndex, setEditingTurnIndex] = createSignal<number | null>(null);
  const [pinnedJumpTurnIndex, setPinnedJumpTurnIndex] = createSignal<number | null>(null);

  function getVirtualListOffsetTop(el: HTMLElement): number {
    const list = untrack(virtualListEl);
    if (!list || !el.contains(list)) return 0;
    const offset = list.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    return Number.isFinite(offset) && offset > 0 ? offset : 0;
  }

  let lastSyncedVirtualKey = "";
  const syncedVirtualLayout = createMemo(() => {
    const key = chatKey();
    const msgs = chat()?.messages ?? [];
    const count = msgs.length;
    const keys = virtualKeys();
    const width = virtualContainerWidth();
    if (key !== lastSyncedVirtualKey || count === 0) {
      lastSyncedVirtualKey = key;
      virtualFeed.reset();
    }
    return virtualFeed.syncItems(
      msgs,
      (_m, i) => keys[i] ?? `msg:${i}`,
      (m) => estimateMessageHeight(m, width),
    );
  });

  const virtualLayout = createMemo(() => {
    syncedVirtualLayout();
    virtualLayoutVersion();
    return virtualFeed.getLayout();
  });

  function applyVirtualMeasuredBatch(
    entries: readonly { key: string; index: number; size: number }[],
  ) {
    if (entries.length === 0) return;
    const el = untrack(messageListEl);
    const listTop = el ? getVirtualListOffsetTop(el) : 0;
    const prevScrollTop = el ? Math.max(0, el.scrollTop - listTop) : 0;
    const isPaused = untrack(readingPaused);
    const res = virtualFeed.updateMeasuredSizesBatch(entries, {
      prevScrollTop,
      isAnchored: !isPaused,
    });
    if (res.changedCount > 0) {
      setVirtualLayoutVersion((v) => v + 1);
      if (el) {
        const currentKey = untrack(readingKey);
        const pos = readingPositions.get(currentKey);
        const keepBottom = !isPaused && (!pos || pos.kind === "bottom") && !explicitReadingId;
        if (keepBottom) {
          const targetBottom = Math.max(0, el.scrollHeight - el.clientHeight);
          if (Math.abs(el.scrollTop - targetBottom) >= 1) {
            el.scrollTop = targetBottom;
          }
        } else if (res.scrollDelta !== 0) {
          el.scrollTop += res.scrollDelta;
        }
        syncReadingViewportState(el);
      }
      if (!isPaused) {
        scroll();
      }
    }
  }

  const heightMotion = createHeightMotionController({
    reportInitialMeasurements: true,
    onMeasureBatch(entries) {
      applyVirtualMeasuredBatch(
        entries.map((e) => ({ key: e.key, index: e.index, size: e.nextHeight })),
      );
    },
  });
  onCleanup(() => {
    heightMotion.dispose();
  });

  let longSelectionCtrl: LongSelectionController | undefined;

  function hasAnyOpenModal(): boolean {
    if (
      activeSubagent() ||
      workspaceModal() ||
      sshModalOpen() ||
      hostKeyModal() ||
      sshAuthQueue().current ||
      globalSearchOpen() ||
      accountAuthModalHost() ||
      artifactModalPath() ||
      lightboxItem() ||
      quickOpenVisible() ||
      fileMenuState()
    ) {
      return true;
    }
    if (typeof document !== "undefined") {
      if (
        document.querySelector("dialog[open]") ||
        document.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return true;
      }
    }
    return false;
  }

  const pinnedTurnIndexes = createMemo(() => {
    const pinned = new Set<number>();
    for (const idx of pinnedSelectionTurns()) pinned.add(idx);
    const findIdx = activeFindTurnIndex();
    if (findIdx !== null) pinned.add(findIdx);
    const globalIdx = pinnedGlobalHitIndex();
    if (globalIdx !== null) pinned.add(globalIdx);
    const editIdx = editingTurnIndex();
    if (editIdx !== null) pinned.add(editIdx);
    const jumpIdx = pinnedJumpTurnIndex();
    if (jumpIdx !== null) pinned.add(jumpIdx);
    const c = chat();
    const len = c?.messages.length ?? 0;
    if (c?.pending && len > 0) pinned.add(len - 1);
    return pinned;
  });

  const virtualRange = createMemo(() => {
    const layout = virtualLayout();
    const el = messageListEl();
    const listTop = el ? getVirtualListOffsetTop(el) : 0;
    const rawScroll = virtualScrollTop();
    return computeVirtualRange({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      scrollTop: Math.max(0, rawScroll - listTop),
      viewportHeight: virtualViewportHeight(),
      overscanPx: 360,
      overscanCount: 3,
      pinnedIndexes: pinnedTurnIndexes(),
    });
  });

  const visibleVirtualKeys = createMemo<string[]>((prev) => {
    const rows = virtualRange().rows;
    if (rows.length === prev.length) {
      let same = true;
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].key !== prev[i]) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    return rows.map((row) => row.key);
  }, []);

  createEffect(
    on(
      () => [chatKey(), (chat()?.messages.length ?? 0) === 0] as const,
      ([key, isEmpty], prev) => {
        if (!prev || key !== prev[0] || (isEmpty && !prev[1])) {
          heightMotion.disarm();
          heightMotion.cancelAll();
          longSelectionCtrl?.cancelPendingSelectAll();
          setPinnedSelectionTurns(EMPTY_PINNED_TURNS);
          setActiveFindTurnIndex(null);
          setPinnedGlobalHitIndex(null);
          setEditingTurnIndex(null);
          setPinnedJumpTurnIndex(null);
          if (isEmpty || untrack(() => chat()?.loading)) {
            setVirtualScrollTop(0);
          }
        }
      },
      { defer: true },
    ),
  );

  onMount(() => {
    longSelectionCtrl = attachLongSelection({
      getContainer: () => (messageContentEl() ?? null) as unknown as ElementLike | null,
      getHistoryRegion: () => (messageListEl() ?? null) as unknown as ElementLike | null,
      getTotalCount: () => (view() === "workspace" && !activeSubagent() ? (chat()?.messages.length ?? 0) : 0),
      getPlainText: (idx) => extractMessagePlainText(chat()?.messages[idx]),
      onPinnedChange: (pinned) => setPinnedSelectionTurns(pinned),
      onPinEndpoints: (endpoints) => setPinnedSelectionTurns(new Set(endpoints)),
      hasOpenModal: () => view() !== "workspace" || hasAnyOpenModal(),
    });
    const handleUnanchorKeyDown = (event: KeyboardEvent) => {
      const el = messageListEl();
      if (
        !el ||
        view() !== "workspace" ||
        activeSubagent() ||
        activeReadingKey !== readingKey() ||
        readingPaused()
      ) {
        return;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const inEditable = isTextNavigationTarget(event.target);
      if (shouldUnanchorOnUserInput({ kind: "keydown", key: event.key, maxScroll, inEditable })) {
        markUserScrollInput();
        pauseReading(el);
      }
    };
    const handlePointerRelease = () => {
      pointerActiveInConversation = false;
    };
    window.addEventListener("keydown", handleUnanchorKeyDown);
    window.addEventListener("pointerup", handlePointerRelease);
    window.addEventListener("pointercancel", handlePointerRelease);
    onCleanup(() => {
      longSelectionCtrl?.dispose();
      longSelectionCtrl = undefined;
      window.removeEventListener("keydown", handleUnanchorKeyDown);
      window.removeEventListener("pointerup", handlePointerRelease);
      window.removeEventListener("pointercancel", handlePointerRelease);
    });
  });

  const ARM_CLICK_SELECTOR =
    'button.md-action-icon-btn, .md-inline-editor button, [aria-expanded], summary, .activity-toggle, .md-code-collapse-toggle';

  function syncEditingTurnState(container: HTMLElement) {
    const editingEl = container.querySelector<HTMLElement>(".md-message.is-editing");
    if (!editingEl) {
      if (untrack(editingTurnIndex) !== null) setEditingTurnIndex(null);
      return;
    }
    const turnEl = editingEl.closest<HTMLElement>("[data-turn-index], [data-msg-index]");
    const raw = turnEl?.getAttribute("data-turn-index") ?? turnEl?.getAttribute("data-msg-index");
    const parsed = raw != null ? Number(raw) : NaN;
    setEditingTurnIndex(Number.isInteger(parsed) && parsed >= 0 ? parsed : null);
  }

  function armHeightMotionFromElement(target: EventTarget | null) {
    if (!(target instanceof Element)) return;
    const turnEl = target.closest<HTMLElement>("[data-turn-index], [data-msg-index]");
    const raw = turnEl?.getAttribute("data-turn-index") ?? turnEl?.getAttribute("data-msg-index");
    const parsed = raw != null ? Number(raw) : NaN;
    heightMotion.arm(Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined);
  }

  createEffect(() => {
    const el = messageListEl();
    if (!el) return;
    const handleClickCapture = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      const hitControl = event.target.closest(ARM_CLICK_SELECTOR);
      if (hitControl) {
        armHeightMotionFromElement(hitControl);
        if (hitControl.matches("button.md-action-icon-btn") || hitControl.closest(".md-inline-editor")) {
          queueMicrotask(() => syncEditingTurnState(el));
        }
      }
    };
    const handleEditKeyCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Enter") return;
      if (!(event.target instanceof Element) || !event.target.closest(".md-inline-editor")) return;
      armHeightMotionFromElement(event.target);
      queueMicrotask(() => syncEditingTurnState(el));
    };
    el.addEventListener("click", handleClickCapture, true);
    el.addEventListener("keydown", handleEditKeyCapture, true);
    onCleanup(() => {
      el.removeEventListener("click", handleClickCapture, true);
      el.removeEventListener("keydown", handleEditKeyCapture, true);
    });
  });

  function resetHostReadingTail(host: string) {
    for (const key of readingTail.keys()) {
      if ((JSON.parse(key) as string[])[0] === host) readingTail.delete(key);
    }
    if (selectedHost() === host) setNewReadingActivity(false);
  }

  function clearDeletedReadingState(host: string, deleted: ReadonlySet<string>, replacementCascade = "") {
    for (const cascade of deleted) {
      const key = readingKeyFor(host, "", cascade);
      readingPositions.delete(key);
      readingTail.delete(key);
      setReadingFolds(key, undefined);
    }
    setConversationNavigation(({ locations, index }) =>
      pruneConversationNavigation(locations, index, currentConversationLocation(), host, deleted, replacementCascade));
  }

  function messageFolds(id: () => string, globalHitId?: () => string): ReadingFolds {
    return {
      read: (part) => {
        const key = readingKey();
        const msgId = id();
        const hitId = globalHitId?.();
        const target = expandedGlobalHit();
        return (
          (target?.key === key && (target.id === msgId || (hitId != null && target.id === hitId))) ||
          readingFolds[key]?.[`${msgId}/${part}`] === true
        );
      },
      write: (part, open) => {
        const key = readingKey();
        const msgId = id();
        const hitId = globalHitId?.();
        const turnIdx = virtualFeed.getIndexByKey(msgId);
        heightMotion.arm(turnIdx >= 0 ? turnIdx : undefined);
        const entry = `${msgId}/${part}`;
        const target = expandedGlobalHit();
        if (target?.key === key && (target.id === msgId || (hitId != null && target.id === hitId))) {
          clearGlobalSearchHit();
        }
        if (!readingFolds[key]) setReadingFolds(key, {});
        setReadingFolds(key, entry, open);
      },
    };
  }

  function clearGlobalSearchHit() {
    setPendingGlobalHit(undefined);
    setExpandedGlobalHit(undefined);
    setPinnedGlobalHitIndex(null);
    clearChatFindHighlights(highlightedGlobalRow);
    highlightedGlobalRow = undefined;
  }

  createEffect(() => {
    const key = readingKey();
    const pending = untrack(pendingGlobalHit);
    const expanded = untrack(expandedGlobalHit);
    if ((pending && pending.key !== key) || (expanded && expanded.key !== key)) clearGlobalSearchHit();
  });

  createEffect(() => {
    const pending = pendingGlobalHit();
    if (!pending) return;
    const timeout = window.setTimeout(() => {
      if (untrack(pendingGlobalHit) !== pending) return;
      clearGlobalSearchHit();
      showToast(zh.globalBodyHitUnavailable, "error");
    }, 12_000);
    onCleanup(() => window.clearTimeout(timeout));
  });

  function captureReadingAnchor(el: HTMLElement) {
    const layout = untrack(virtualLayout);
    if (layout.offsets.length > 0) {
      const listTop = getVirtualListOffsetTop(el);
      const relScrollTop = Math.max(0, el.scrollTop - listTop);
      const anchor = captureVirtualReadingAnchor(layout.offsets, relScrollTop);
      if (anchor) {
        const topAdjustment = listTop - Math.min(el.scrollTop, listTop);
        return topAdjustment !== 0
          ? { id: anchor.id, offset: anchor.offset + topAdjustment }
          : anchor;
      }
    }
    const top = el.getBoundingClientRect().top;
    const pendingRow = el.querySelector<HTMLElement>('[data-reading-id="pending-prompt"]');
    return pendingRow
      ? { id: "pending-prompt", offset: pendingRow.getBoundingClientRect().top - top }
      : undefined;
  }

  function syncReadingBottomDistance(el: HTMLElement) {
    const dist = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
    if (Math.abs(dist - untrack(readingDistToBottom)) >= 1) {
      setReadingDistToBottom(dist);
    }
  }

  function syncReadingViewportState(el: HTMLElement) {
    lastReadingViewport = readViewport(el);
    syncReadingBottomDistance(el);
    if (el.scrollTop !== untrack(virtualScrollTop)) {
      setVirtualScrollTop(el.scrollTop);
    }
  }

  function pauseReading(el: HTMLElement) {
    readingPositions.set(activeReadingKey, { kind: "anchor", anchor: captureReadingAnchor(el) });
    syncReadingBottomDistance(el);
    setReadingPaused(true);
  }

  function resumeReadingBottom() {
    explicitReadingId = undefined;
    setPinnedJumpTurnIndex(null);
    readingPositions.set(readingKey(), { kind: "bottom" });
    setReadingPaused(false);
    setReadingDistToBottom(0);
    setNewReadingActivity(false);
    scroll();
  }

  function handleReadingScroll(el: HTMLElement) {
    if (el !== messageListEl() || activeReadingKey !== readingKey()) return;
    setVirtualScrollTop(el.scrollTop);
    syncReadingBottomDistance(el);
    const jumpIdx = untrack(pinnedJumpTurnIndex);
    if (jumpIdx !== null) {
      const range = untrack(virtualRange);
      if (jumpIdx >= range.startIndex && jumpIdx <= range.endIndex) {
        setPinnedJumpTurnIndex(null);
      }
    }
    const current = readViewport(el);
    const wasPaused = readingPaused();
    const intent = readingScrollIntent(lastReadingViewport, current, wasPaused);
    lastReadingViewport = current;
    if (intent === "anchor") {
      if (wasPaused || hasRecentUserScrollInput()) {
        explicitReadingId = undefined;
        pauseReading(el);
      } else {
        // Layout/composer resize or browser clamp produced an async scroll event without user input:
        // keep bottom-following intact instead of falsely pausing and freezing the feed.
        scroll();
      }
    } else if (intent === "bottom") {
      readingPositions.set(activeReadingKey, { kind: "bottom" });
      setReadingPaused(false);
      setNewReadingActivity(false);
    }
  }

  function readViewport(el: HTMLElement): ReadingViewport {
    return { top: el.scrollTop, max: Math.max(0, el.scrollHeight - el.clientHeight) };
  }

  function startPromptFollow(key: string) {
    if (key !== chatKey()) return;
    explicitReadingId = undefined;
    lastUserScrollInputAt = 0;
    readingPositions.set(readingKey(), { kind: "bottom" });
    setReadingPaused(false);
    setReadingDistToBottom(0);
    setNewReadingActivity(false);
    const el = untrack(messageListEl);
    if (el) {
      lastReadingViewport = readViewport(el);
      restoreReadingPosition();
    }
  }

  onCleanup(() => cancelAnimationFrame(scrollFrame));
  function scroll() {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      restoreReadingPosition();
    });
  }

  function restoreReadingPosition() {
    const el = messageListEl();
    const key = readingKey();
    if (!el || activeReadingKey !== key || chat()?.loading) return;
    let position = readingPositions.get(key) ?? { kind: "bottom" };
    if (
      ((position.kind === "prompt" && position.id === "pending-prompt") ||
        (position.kind === "anchor" && position.anchor?.id === "pending-prompt")) &&
      !pendingUserEcho[chatKey()]
    ) {
      const turns = chat()?.messages ?? [];
      let promptIndex = turns.length - 1;
      while (promptIndex >= 0 && turns[promptIndex].role !== "you") promptIndex--;
      if (promptIndex >= 0) {
        const id = virtualKeys()[promptIndex] ?? readingIds()[promptIndex];
        position = position.kind === "prompt" ? { kind: "prompt", id }
          : { kind: "anchor", anchor: { id, offset: position.anchor!.offset } };
        readingPositions.set(key, position);
      }
    }
    const listTop = getVirtualListOffsetTop(el);
    const getOffsetByAnyId = (id: string) => {
      const direct = virtualFeed.getOffsetByKey(id);
      if (direct) return direct;
      const readingIdx = readingIds().indexOf(id);
      return readingIdx >= 0 ? virtualFeed.getOffset(readingIdx) : undefined;
    };
    const rawVirtualOffset = virtualReadingOffsetOf(getOffsetByAnyId, el.scrollTop);
    const containerTop = el.getBoundingClientRect().top;
    const offsetOf = (id: string) => {
      const virtualOffset = rawVirtualOffset(id);
      if (virtualOffset !== undefined) return virtualOffset + listTop;
      const row = el.querySelector<HTMLElement>(`[data-reading-id="${CSS.escape(id)}"]`);
      return row ? row.getBoundingClientRect().top - containerTop : undefined;
    };
    const bottom = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
    const plan = readingScrollPlan(position, explicitReadingId, offsetOf, bottom);
    if (!plan) {
      syncReadingBottomDistance(el);
      if (el.scrollTop !== untrack(virtualScrollTop)) {
        setVirtualScrollTop(el.scrollTop);
      }
      if (
        position.kind === "anchor" &&
        (!position.anchor || !getOffsetByAnyId(position.anchor.id)) &&
        position.anchor?.id !== "pending-prompt"
      ) {
        pauseReading(el);
      }
      return;
    }
    const delta = plan.jumped ? plan.delta - el.clientHeight / 3 : plan.delta;
    if (Math.abs(delta) >= 1) {
      el.scrollTop += delta;
    }
    syncReadingViewportState(el);
    if (plan.jumped || plan.stopAtPrompt) {
      explicitReadingId = undefined;
      pauseReading(el);
    } else if (position.kind === "prompt" && !chat()?.pending) {
      readingPositions.set(key, { kind: "bottom" });
    }
  }

  createEffect(() => {
    const key = readingKey();
    const el = messageListEl();
    const content = messageContentEl();
    if (activeReadingKey !== key) {
      if (activeReadingKey) setChatFindOpen(false);
      activeReadingKey = key;
      explicitReadingId = undefined;
      setReadingPaused(readingPositions.get(key)?.kind === "anchor");
      setReadingDistToBottom(0);
      setNewReadingActivity(false);
    }
    if (!content || !el) return;
    lastReadingViewport = readViewport(el);
    syncReadingBottomDistance(el);
    const syncViewportMetrics = () => {
      if (el.clientHeight > 0 && el.clientHeight !== untrack(virtualViewportHeight)) {
        setVirtualViewportHeight(el.clientHeight);
      }
      const nextWidth = Math.round(content.clientWidth);
      const prevWidth = untrack(virtualContainerWidth);
      if (nextWidth > 0 && Math.abs(nextWidth - prevWidth) >= 16) {
        const invalidated = Math.abs(nextWidth - prevWidth) >= 24;
        if (invalidated) {
          virtualFeed.invalidateMeasured();
        }
        setVirtualContainerWidth(nextWidth);
        if (invalidated) {
          requestAnimationFrame(() => heightMotion.measureAllMounted());
        }
      }
      if (el.scrollTop !== untrack(virtualScrollTop)) {
        setVirtualScrollTop(el.scrollTop);
      }
      syncReadingBottomDistance(el);
    };
    syncViewportMetrics();
    if (!untrack(() => chat()?.loading)) {
      restoreReadingPosition();
    }
    const observer = new ResizeObserver(() => {
      syncViewportMetrics();
      restoreReadingPosition();
    });
    observer.observe(content);
    observer.observe(el);
    scroll();
    onCleanup(() => observer.disconnect());
  });

  createEffect(() => {
    const key = readingKey();
    const stamp = readingTailStamp(chat()?.messages ?? []);
    const previous = readingTail.get(key);
    if (stamp[0] === 0) {
      readingTail.delete(key);
      return;
    }
    readingTail.set(key, stamp);
    if (previous?.some((part, index) => part !== stamp[index]) && untrack(readingPaused)) setNewReadingActivity(true);
  });

  const minimapItems = createMemo<MinimapItem[]>((prev) => {
    const msgs = chat()?.messages ?? [];
    const items: MinimapItem[] = [];
    let changed = false;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.text || m.cancelled) {
        // Keep the previous object for unchanged entries so the minimap does
        // not rebuild every row on each streamed chunk.
        const old = prev[items.length];
        if (old && old.index === i && old.role === m.role && old.text === m.text) {
          items.push(old);
        } else {
          items.push({ index: i, role: m.role, text: m.text });
          changed = true;
        }
      }
    }
    return !changed && items.length === prev.length ? prev : items;
  }, []);

  const minimapModelEntries = createMemo<MinimapModelEntry[]>(() => {
    const msgs = chat()?.messages ?? [];
    const layout = virtualLayout();
    return buildMinimapModelEntries(msgs, layout.offsets, layout.totalHeight, {
      filterEmpty: true,
    });
  });

  const minimapActiveOffsets = createMemo<VirtualItemOffset[]>(() => {
    const layout = virtualLayout();
    const entries = minimapModelEntries();
    const offsets: VirtualItemOffset[] = [];
    for (let i = 0; i < entries.length; i++) {
      const off = layout.offsets[entries[i].index];
      if (off) offsets.push(off);
    }
    return offsets;
  });

  const chatFindVirtualMessages = createMemo(() => {
    if (activeSubagent()) return undefined;
    if (!chatFindOpen()) return [];
    const msgs = chat()?.messages ?? [];
    return msgs.map((m, i) => ({ index: i, text: extractMessagePlainText(m) }));
  });

  const isLastChatMessage = createSelector(() => chat()?.messages.at(-1));

  function scrollToVirtualIndex(
    index: number,
    align: ScrollToIndexAlign = "center",
    marginPx = 0,
  ): boolean {
    const el = untrack(messageListEl);
    const layout = untrack(virtualLayout);
    if (!el || index < 0 || index >= layout.offsets.length) return false;
    const listTop = getVirtualListOffsetTop(el);
    const relTarget = computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: el.clientHeight,
      index,
      align,
      currentScrollTop: Math.max(0, el.scrollTop - listTop),
      marginPx,
    });
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const nextScrollTop = Math.max(0, Math.min(maxScroll, relTarget + listTop));
    el.scrollTop = nextScrollTop;
    syncReadingViewportState(el);
    return true;
  }

  function ensureVirtualTurnMounted(index: number, align: ScrollToIndexAlign = "center") {
    const el = untrack(messageListEl);
    if (!el) return;
    explicitReadingId = undefined;
    setPinnedJumpTurnIndex(index);
    scrollToVirtualIndex(index, align);
    pauseReading(el);
  }

  function jumpToMessage(index: number) {
    const el = untrack(messageListEl);
    const layout = untrack(virtualLayout);
    if (!el || index < 0 || index >= layout.offsets.length) return;
    explicitReadingId = undefined;
    setPinnedJumpTurnIndex(index);
    scrollToVirtualIndex(index, "start", 24);
    pauseReading(el);
  }

  function jumpToChatFindMatch(target: HTMLElement) {
    const el = messageListEl();
    if (!el?.contains(target) || activeReadingKey !== readingKey()) return;
    explicitReadingId = undefined;
    el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 3;
    syncReadingViewportState(el);
    pauseReading(el);
  }

  createEffect(() => {
    const pending = pendingGlobalHit();
    const el = messageListEl();
    if (!pending || !el || pending.key !== readingKey() || chat()?.loading || chatHydrating()) return;
    const hit = findConversationBodyHit(chat()?.messages ?? [], readingIds(), pending.hit.query, pending.hit.messageId);
    if (!hit || hit.messageId !== pending.hit.messageId) {
      if (chat()?.messages.length || chat()?.error) {
        clearGlobalSearchHit();
        showToast(zh.globalBodyHitUnavailable, "error");
      }
      return;
    }
    setExpandedGlobalHit({ key: pending.key, id: hit.messageId });
    setPinnedGlobalHitIndex(hit.index);
    untrack(() => {
      scrollToVirtualIndex(hit.index, "center");
    });
    let frame = 0;
    let attempts = 0;
    const locateAndHighlight = () => {
      frame = 0;
      if (untrack(pendingGlobalHit) !== pending || readingKey() !== pending.key) return;
      const row =
        el.querySelector<HTMLElement>(`[data-reading-id="${CSS.escape(hit.messageId)}"]`) ??
        el.querySelector<HTMLElement>(`[data-turn-index="${hit.index}"]`);
      if (!row) {
        if (attempts < 3) {
          attempts += 1;
          frame = requestAnimationFrame(locateAndHighlight);
          return;
        }
        clearGlobalSearchHit();
        showToast(zh.globalBodyHitUnavailable, "error");
        return;
      }
      const marks = highlightChatMatches(row, hit.query).marks;
      if (marks.length) {
        highlightedGlobalRow = row;
        focusChatFindMatch(marks, 0, jumpToChatFindMatch);
      } else {
        jumpToChatFindMatch(row);
      }
      setPendingGlobalHit(undefined);
    };
    frame = requestAnimationFrame(locateAndHighlight);
    onCleanup(() => {
      if (frame) cancelAnimationFrame(frame);
    });
  });

  // Error Diagnosis & Notifications
  async function diagnoseAndStoreError(activeKey: string, rawError: string) {
    try {
      const diagnosed = await invoke<ErrorDiagnosis>("diagnose_error_zh", { rawError });
      setChats(activeKey, "lastErrorDiagnosis", {
        ...diagnosed,
        occurredAt: new Date().toISOString(),
      });
    } catch {
      setChats(activeKey, "lastErrorDiagnosis", {
        category: "runtime",
        title: zh.diagnoseAndStoreErrorTitle,
        suggestion: zh.diagnoseAndStoreErrorSuggestion,
        raw: rawError,
        occurredAt: new Date().toISOString(),
      });
    }
  }

  function focusConversationFromNotification(host: string, projectPath: string, cascadeId: string) {
    if (typeof window !== "undefined") window.focus();
    const conv = hostHistory(host).items.find((it) => it.cascadeId === cascadeId);
    if (conv) {
      void resumeConversation(host, projectPath || conv.workspacePaths[0] || "", conv);
    } else {
      openInWorkspace(host, projectPath, cascadeId);
    }
  }

  function notifyIfNeeded(
    kind: "approval" | "finished",
    host: string,
    projectPath: string,
    cascadeId: string,
    summary?: string,
  ) {
    const isFocusedOnChat =
      windowFocused() &&
      typeof document !== "undefined" &&
      !document.hidden &&
      view() === "workspace" &&
      selectedHost() === host &&
      selectedCascade() === cascadeId;
    const conv = hostHistory(host).items.find((it) => it.cascadeId === cascadeId);
    const title = conv?.title || basename(projectPath) || t.sidebar.untitledConversation;

    if (kind === "finished" && cascadeId && !isFocusedOnChat) {
      const key = makeUnreadKey(host, cascadeId);
      setUnreadMap((prev) => ({
        ...prev,
        [key]: {
          host,
          projectPath,
          cascadeId,
          title,
          summary,
          updatedAt: new Date().toISOString(),
        },
      }));
    }

    const notifSettings = normalizeNotificationSettings(settings());
    if (
      shouldDispatchDesktopNotification({
        settings: notifSettings,
        kind,
        isFocusedOnChat,
      })
    ) {
      const notificationId = buildNotificationId(host, cascadeId, kind);
      const notifTitle = kind === "approval" ? zh.notifyIfNeeded : zh.notifyIfNeeded3;
      const notifBody =
        kind === "approval"
          ? zh.notifyIfNeeded2(title)
          : `${title}：${summary ? summary.replace(/\s+/g, " ").slice(0, 80) : zh.preview}`;

      void dispatchDesktopNotification({
        id: notificationId,
        title: notifTitle,
        body: notifBody,
        host,
        projectPath,
        cascadeId,
        onClick: () => {
          clearUnread(host, cascadeId);
          focusConversationFromNotification(host, projectPath, cascadeId);
        },
      });

      void playNotificationSound(notifSettings.notificationSound, {
        debouncer: notificationSoundDebouncer,
      });

      if (kind === "approval" && notifSettings.notificationDockBadge) {
        void requestWindowAttention(false);
      }
    }
  }

  // Streaming Event Handling, Send Payload, Queue Auto-Dispatch & Edit-Resend
  function readComposerDraft(key: string): ComposerDraft {
    return {
      rawText: drafts[key] ?? "",
      ordered: orderedDrafts[key],
      images: composerImages[key] ?? [],
      quotes: composerQuotes[key] ?? [],
      pastedBlocks: composerPastes[key] ?? [],
    };
  }

  function storedDraftScopes() {
    const keys = new Set([...Object.keys(drafts), ...Object.keys(composerImages), ...Object.keys(composerQuotes),
      ...Object.keys(composerPastes), ...Object.keys(failedComposerDrafts), ...Object.keys(queues)]);
    return Object.fromEntries([...keys].flatMap((key) => {
      const draft = readComposerDraft(key);
      const failed = failedComposerDrafts[key];
      const queue = queues[key];
      return hasComposerDraftContent(draft) || failed?.length || queue?.length ? [[key, { draft, failed, queue }]] : [];
    }));
  }

  const hasOpenDraftEditor = () => Boolean(document.querySelector(".chat-composer-queue-editor, .md-inline-editor, .chat-composer-paste-modal"));

  const ensureDraftsRestored = createDraftRestoreGate(async () => {
    if (persistedDraftRevision !== undefined) return true;
    const snapshot = await invoke<DraftSnapshot | false>("load_composer_drafts");
    if (snapshot === false) return false;
    const stored = snapshot.store ? unpackDraftArchive(snapshot.store) : {};
    const baseline = draftContents(stored);
    batch(() => {
      for (const [key, entry] of Object.entries(stored)) {
        if (!hasComposerDraftContent(readComposerDraft(key))) writeComposerDraft(key, entry.draft);
        else if (hasComposerDraftContent(entry.draft)) {
          retainFailedComposerDraft(key, snapshotComposerDraft(makeUid("restored-draft"), entry.draft));
        }
        if (entry.failed?.length) setFailedComposerDrafts(key, [...(failedComposerDrafts[key] ?? []), ...entry.failed]);
        if (entry.queue?.length) {
          for (const item of entry.queue) heldRestoredQueue.add(item.id);
          setQueues(key, [...(queues[key] ?? []), ...entry.queue]);
        }
      }
      const host = selectedHost();
      const project = selectedPath();
      const current = selectedCascade();
      if (host && isTemporaryCascadeId(current) && (!current || isTempChatEmpty(host, project, current))) {
        const restoredTemp = findRestoredTemporaryCascadeId(Object.keys(stored), host, project);
        if (restoredTemp && restoredTemp !== current) {
          migrateConversationApproval(host, current, restoredTemp);
          migrateBrowserSessionKey(
            makeChatKey(host, project, current),
            makeChatKey(host, project, restoredTemp),
          );
          activeTempByProject.set(makeProjectScopeKey(host, project), restoredTemp);
          selectCascade(restoredTemp);
          if (current) {
            setConversationNavigation(({ locations, index }) =>
              migrateConversationNavigation(locations, index, host, project, current, restoredTemp));
          }
        }
      }
    });
    persistedDraftContents = baseline;
    persistedDraftRevision = snapshot.revision;
  });

  function serializeDraftOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = draftSaveChain.then(operation);
    draftSaveChain = result.then(() => {}, () => {});
    return result;
  }

  async function restoreStoredDrafts() {
    try {
      await serializeDraftOperation(ensureDraftsRestored);
    } catch {
      showToast(zh.draftRestoreFailed, "error");
    } finally {
      setDraftStorageReady(true);
    }
  }

  const reportDraftSave = createDraftSaveReporter(() => showToast(zh.draftSaveFailed, "error"));

  function queuedDraftSave(forExit: boolean) {
    clearTimeout(draftSaveTimer);
    return serializeDraftOperation(() => reportDraftSave(async () => {
      if (forExit) {
        const savedSettings = await invoke<AppSettings>("get_app_settings");
        if (!savedSettings.persistComposerDrafts) return false;
      } else if (!settings().persistComposerDrafts) return false;
      if (!await ensureDraftsRestored()) return false;
      for (;;) {
        const scopes = storedDraftScopes();
        const contents = draftContents(scopes);
        if (contents === persistedDraftContents) return true;
        const result = await invoke<DraftMutation | null>("save_composer_drafts", {
          expectedRevision: persistedDraftRevision, store: draftArchive(scopes),
        });
        if (!result) return false;
        if (result.status === "conflict") {
          if (forExit) showToast(zh.draftWriteConflict, "error");
          throw new Error(zh.draftWriteConflict);
        }
        persistedDraftRevision = result.revision;
        persistedDraftContents = contents;
        if (!forExit) return true;
      }
    }, !forExit));
  }

  function flushStoredDrafts() {
    if (draftStorageReady() && settings().persistComposerDrafts) void queuedDraftSave(false);
  }

  createEffect(() => {
    if (!draftStorageReady() || !settings().persistComposerDrafts) return;
    // Subscribe to nested draft state without encoding the archive on each keystroke.
    JSON.stringify(storedDraftScopes(), (key, value) => key === "base64" || key === "previewUrl" ? undefined : value);
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => void flushStoredDrafts(), 500);
  });
  createEffect(on(chatKey, () => void untrack(flushStoredDrafts), { defer: true }));
  onCleanup(() => clearTimeout(draftSaveTimer));

  async function clearSavedComposerDrafts() {
    try {
      const expected = await serializeDraftOperation(async () => {
        if (persistedDraftRevision !== undefined) return persistedDraftRevision;
        if (await ensureDraftsRestored() && persistedDraftRevision !== undefined) return persistedDraftRevision;
        return invoke<string>("composer_draft_revision");
      });
      const confirmed = await askConfirm({
        title: zh.clearDraftStorageTitle, message: zh.clearDraftStorageWarning, tone: "danger",
      });
      if (!confirmed) return;
      const removal = captureDraftRemoval(storedDraftScopes());
      clearTimeout(draftSaveTimer);
      const cleared = await serializeDraftOperation(async () => {
        const result = await invoke<DraftMutation>("clear_composer_drafts", { expectedRevision: persistedDraftRevision ?? expected });
        if (result.status === "conflict") {
          showToast(zh.draftWriteConflict, "error");
          return false;
        }
        persistedDraftRevision = result.revision;
        persistedDraftContents = "{}";
        batch(() => {
          for (const [key, scope] of Object.entries(storedDraftScopes())) {
            const remaining = removal(key, scope);
            if (remaining.draft !== scope.draft) writeComposerDraft(key, remaining.draft);
            if (remaining.failed !== scope.failed) setFailedComposerDrafts(key, remaining.failed);
            if (remaining.queue !== scope.queue) {
              const surviving = new Set(remaining.queue?.map((item) => item.id));
              for (const item of scope.queue ?? []) if (!surviving.has(item.id)) heldRestoredQueue.delete(item.id);
              setQueues(key, remaining.queue ?? []);
            }
          }
        });
        setDraftStorageReady(true);
        return true;
      });
      if (cleared) flushStoredDrafts();
    } catch {
      showToast(zh.draftSaveFailed, "error");
    }
  }

  function writeComposerDraft(key: string, draft: ComposerDraft) {
    batch(() => {
      setDrafts(key, draft.rawText);
      setOrderedDrafts(key, draft.ordered);
      setComposerImages(key, [...draft.images]);
      setComposerQuotes(key, [...draft.quotes]);
      setComposerPastes(key, [...draft.pastedBlocks]);
    });
  }

  function retainFailedComposerDraft(key: string, draft: FailedComposerDraft) {
    setFailedComposerDrafts(key, (prev) => [...(prev ?? []), draft]);
  }

  function dismissFailedComposerDraft(id: string) {
    const key = chatKey();
    setFailedComposerDrafts(key, (prev) => removeFailedComposerDraft(prev ?? [], id));
    composerInputRef?.focus();
  }

  function clearDeletedConversationDrafts(host: string, deleted: ReadonlySet<string>) {
    batch(() => {
      for (const key of Object.keys(storedDraftScopes())) {
        const [draftHost, , conversation] = JSON.parse(key) as [string, string, string];
        if (draftHost !== host || !deleted.has(conversation)) continue;
        writeComposerDraft(key, { rawText: "", images: [], quotes: [], pastedBlocks: [] });
        for (const item of queues[key] ?? []) heldRestoredQueue.delete(item.id);
        setQueues(key, []);
        setFailedComposerDrafts(key, undefined);
      }
    });
  }

  function restoreFailedComposerDraft(id: string) {
    const key = chatKey();
    const recovery = takeFailedComposerDraft(failedComposerDrafts[key] ?? [], id, readComposerDraft(key));
    if (!recovery) return;
    batch(() => {
      writeComposerDraft(key, recovery.draft);
      setFailedComposerDrafts(key, recovery.remaining);
    });
    composerInputRef?.focus();
  }

  function applyTelemetryEvent(activeKey: string, incoming: StreamTelemetry) {
    const prevSpeeds = chats[activeKey]?.speedHistory ?? [];
    const nextSpeeds =
      typeof incoming.decodeTokPerSec === "number" && Number.isFinite(incoming.decodeTokPerSec) && incoming.decodeTokPerSec > 0
        ? [...prevSpeeds.slice(-29), incoming.decodeTokPerSec]
        : prevSpeeds;
    const now = Date.now();
    const hasCacheSignal =
      incoming.cacheExpiresAt != null ||
      incoming.cacheHitRate != null ||
      (incoming.contextTokens != null && incoming.contextTokens > 0);
    const enriched: StreamTelemetry =
      hasCacheSignal && incoming.cacheExpiresAt == null
        ? {
            ...incoming,
            cacheExpiresAt: now + defaultModelCacheWindowMs(session().model ?? ""),
          }
        : incoming;
    setChats(activeKey, {
      telemetry: enriched,
      speedHistory: nextSpeeds,
      lastActivityAt: now,
    });
  }

  async function handleComposerPayload(payload: ComposerSendPayload): Promise<boolean> {
    const key = chatKey();
    if (isResending(key)) return false;
    const trimmed = payload.text.trim();

    // Local /goal handling
    if (/^\/goal(?:\s|$)/i.test(trimmed)) {
      const arg = trimmed.replace(/^\/goal\s*/i, "").trim();
      writeComposerDraft(key, { rawText: "", images: [], quotes: [], pastedBlocks: [] });
      if (!arg || arg.toLowerCase() === "clear" || arg === commonText.clear) {
        updateCurrentGoal(null);
        showToast(zh.handleComposerPayload2, "info");
      } else {
        updateCurrentGoal({ text: arg, completed: false, updatedAt: Date.now() });
        showToast(zh.handleComposerPayload3, "success");
      }
      return true;
    }

    // Local /btw handling
    if (/^\/btw(?:\s|$)/i.test(trimmed)) {
      const arg = trimmed.replace(/^\/btw\s*/i, "").trim();
      const snapshot = snapshotComposerDraft(makeUid("failed-draft"), payload);
      writeComposerDraft(key, { rawText: "", images: [], quotes: [], pastedBlocks: [] });
      if (!arg) {
        // Open an empty side card ready for input
        const host = selectedHost();
        const project = selectedPath();
        const parentCascadeId = activePersistedCascade();
        const nowIso = new Date().toISOString();
        const list = [...(btwThreads[key] ?? [])];
        list.push({
          id: makeUid("btw-thread"),
          title: zh.handleComposerPayloadTitle,
          turns: [],
          createdAt: Date.now(),
          parentCascadeId,
          sideCascadeId: null,
          collapsed: false,
          createdAtIso: nowIso,
          updatedAtIso: nowIso,
        });
        setBtwThreads(key, list);
        showToast(zh.handleComposerPayload4, "info");
        resumeReadingBottom();
        return true;
      }
      return withComposerDraftRecovery(
        () => askBtwQuestion(arg),
        () => retainFailedComposerDraft(key, snapshot),
      );
    }

    return sendMessageInternal({
      host: selectedHost(),
      project: selectedPath(),
      initialCascade: selectedCascade(),
      text: payload.text,
      images: payload.images,
      effort: payload.effort,
      draftToClear: payload,
    });
  }

  async function send(override?: string): Promise<boolean> {
    const activeKey = chatKey();
    const text = (override ?? drafts[activeKey])?.trim() ?? "";
    if (!text) return false;
    return sendMessageInternal({
      host: selectedHost(),
      project: selectedPath(),
      initialCascade: selectedCascade(),
      text,
      images: override ? [] : [...(composerImages[activeKey] ?? [])],
      effort: selectedEffort(),
      draftToClear: override ? undefined : readComposerDraft(activeKey),
    });
  }

  function applyStreamingAssistantPatch(
    key: string,
    patch: { text?: string; cancelled?: boolean },
  ) {
    const msgs = chats[key]?.messages ?? [];
    const lastIdx = msgs.length - 1;
    if (lastIdx >= 0 && msgs[lastIdx]?.role === "assistant") {
      if (patch.text !== undefined) {
        setChats(key, "messages", lastIdx, "text", patch.text);
      }
      if (patch.cancelled !== undefined) {
        setChats(key, "messages", lastIdx, "cancelled", patch.cancelled);
      }
      return;
    }
    setChats(key, "messages", [
      ...msgs,
      {
        role: "assistant",
        text: patch.text ?? "",
        ...(patch.cancelled ? { cancelled: true } : {}),
      },
    ]);
  }

  function isQueuedItemEditing(key: string, id: string) {
    const edit = queuedEdit();
    return edit?.key === key && edit.id === id;
  }

  function beginQueueEdit(id: string): ReturnType<NonNullable<ChatComposerProps["onBeginQueueEdit"]>> {
    const key = chatKey();
    if (queuedEdit() || !queues[key]?.some((item) => item.id === id)) return;
    const token = Symbol();
    setQueuedEdit({ key, id, token });
    const scope = () => {
      const edit = queuedEdit();
      return edit?.token === token ? edit.key : undefined;
    };
    return {
      scope,
      save(payload) {
        const destination = scope();
        if (!destination || chatKey() !== destination) return;
        const index = queues[destination]?.findIndex((item) => item.id === id) ?? -1;
        if (index >= 0) setQueues(destination, index, (item) => updateQueuedDraft(item, payload));
      },
      close() {
        if (scope() !== undefined) setQueuedEdit(undefined);
      },
    };
  }

  function dispatchQueuedMessage(key: string, host: string, project: string, initialCascade: string, revealPrompt = false) {
    if (isResending(key)) return;
    return dispatchQueueHead(key, (item) =>
      sendMessageInternal({
        host,
        project,
        initialCascade,
        text: item.text,
        images: item.images,
        effort: selectedEffort(),
        revealPrompt,
      }),
    );
  }

  async function sendQueuedMessageNow(
    key: string,
    host: string,
    project: string,
    initialCascade: string,
    id: string,
  ) {
    if (
      !host ||
      (!persistedCascadeId(initialCascade) && Boolean(project) && !projectPaths(host).includes(project)) ||
      !canSendQueuedMessageNow(key, initialCascade) ||
      isQueuedItemEditing(key, id)
    ) return;
    const item = queues[key]?.find((item) => item.id === id);
    if (!item) return;
    setQueues(key, (prev) => (prev ?? []).filter((q) => q.id !== id));
    const ok = await sendMessageInternal({
      host,
      project,
      initialCascade,
      text: item.text,
      images: item.images,
      effort: selectedEffort(),
      allowWhilePending: !isTemporaryCascadeId(initialCascade),
    });
    if (!ok) {
      setQueues(key, (prev) => [{ ...item, dispatchFailed: true }, ...(prev ?? [])]);
      showToast(zh.sendQueuedMessageFailed, "error");
    } else {
      heldRestoredQueue.delete(item.id);
    }
  }

  async function sendMessageInternal(params: {
    host: string;
    project: string;
    initialCascade: string;
    text: string;
    images?: readonly ComposerImageAttachment[];
    effort?: ReasoningEffort;
    draftToClear?: ComposerDraft;
    allowWhilePending?: boolean;
    revealPrompt?: boolean;
  }): Promise<boolean> {
    const { host, project, initialCascade } = params;
    const backendCascadeId = persistedCascadeId(initialCascade);
    const activeKey = makeChatKey(host, project, initialCascade);
    const text = params.text.trim();
    const imageList = params.images ?? [];
    const model = sessions[hostKey(host)]?.model;
    const canSendToTarget = canDispatchToTarget({
      host,
      project,
      configuredProjects: allConfiguredProjectPaths(host),
      backendCascadeId,
      phase: sessions[hostKey(host)]?.phase,
      model,
    });
    const wasPending = Boolean(chats[activeKey]?.pending);
    if (
      (!text && imageList.length === 0) ||
      !model ||
      !canSendToTarget ||
      isResending(activeKey) ||
      ((!params.allowWhilePending || !backendCascadeId) && wasPending)
    ) {
      return false;
    }

    const epoch = epochs.get(host);
    const displayText =
      text ||
      imageList.map((img, i) => `[Image #${img.index || i + 1}]`).join(" ");
    const wireImages: ImageAttachment[] = imageList.map((img) => ({
      name: img.name,
      mimeType: img.mimeType,
      base64: img.base64,
    }));

    // Show instant 0ms user bubble echo without mutating LS-owned `messages` array.
    const existingMsgs = chats[activeKey]?.messages ?? [];
    const prevYouCount = existingMsgs.filter((m) => m.role === "you").length;
    const failedDraft = params.draftToClear && snapshotComposerDraft(makeUid("failed-draft"), params.draftToClear);
    batch(() => {
      setPendingUserEcho(activeKey, {
        text: text || displayText,
        images: imageList.map((img, i) => ({
          index: img.index || i + 1,
          name: img.name,
          mimeType: img.mimeType,
          dataUrl: img.previewUrl || `data:${img.mimeType};base64,${img.base64}`,
        })),
        prevYouCount,
      });

      // Mark sending immediately; messages themselves come strictly from the persistent
      // StreamAgentStateUpdates subscription so UI state can never diverge from LS.
      setChats(activeKey, {
        cascadeId: backendCascadeId || undefined,
        messages: existingMsgs,
        loading: false,
        error: undefined,
        lastErrorDiagnosis: null,
        pending: true,
        stopping: false,
        approvals: wasPending ? (chats[activeKey]?.approvals ?? []) : [],
        diffs: chats[activeKey]?.diffs ?? [],
        liveActivities: chats[activeKey]?.liveActivities ?? [],
        planSteps: chats[activeKey]?.planSteps ?? [],
        telemetry: chats[activeKey]?.telemetry ?? null,
        speedHistory: chats[activeKey]?.speedHistory ?? [],
        lastActivityAt: Date.now(),
        turnStartedAtMs: wasPending ? (chats[activeKey]?.turnStartedAtMs ?? Date.now()) : Date.now(),
      });
      if (failedDraft) {
        writeComposerDraft(activeKey, { rawText: "", images: [], quotes: [], pastedBlocks: [] });
      }
      if (backendCascadeId) clearUnread(host, backendCascadeId);
    });
    if (params.revealPrompt !== false) startPromptFollow(activeKey);
    if (chatKey() === activeKey) scroll();

    void releaseBrowserHumanTakeoverForSession(activeKey);

    try {
      const ws =
        host === selectedHost() && activeWorkspace() && normalizePath(activeWorkspace()!.primaryPath) === normalizePath(project)
          ? activeWorkspace()
          : hostWorkspaces(host).find((w) => normalizePath(w.primaryPath) === normalizePath(project));
      const { effectivePolicy: sentApprovalPolicy } = resolveConversationApprovalPolicy(
        conversationApprovalOverrides(),
        host,
        initialCascade,
        settings().approvalPolicy,
      );
      const returnedCascadeId = await invoke<string>("dispatch_message", {
        host,
        project,
        model,
        text: text || displayText,
        cascadeId: backendCascadeId || null,
        images: wireImages.length > 0 ? wireImages : null,
        effort: params.effort ?? (selectedEffort() || null),
        workspaceId: ws?.id ?? null,
        workspacePaths: ws?.paths.length ? ws.paths : project ? [project] : null,
        approvalPolicy: sentApprovalPolicy,
      });
      if (epochs.get(host) !== epoch) return false;
      if (returnedCascadeId && returnedCascadeId !== backendCascadeId) {
        batch(() => {
          const echoToMove = pendingUserEcho[activeKey];
          setPendingUserEcho(activeKey, null);
          if (echoToMove) {
            const nextKey = makeChatKey(host, project, returnedCascadeId);
            setPendingUserEcho(nextKey, echoToMove);
          }
          migrateGoalAndSideState(host, project, initialCascade, returnedCascadeId);
          if (isTemporaryCascadeId(initialCascade)) {
            const draftKey = readingKeyFor(host, project, initialCascade);
            const nextKey = readingKeyFor(host, project, returnedCascadeId);
            const position = readingPositions.get(draftKey);
            if (position) readingPositions.set(nextKey, position);
            readingPositions.delete(draftKey);
            const folds = readingFolds[draftKey];
            if (folds) {
              setReadingFolds(nextKey, { ...folds, ...readingFolds[nextKey] });
              setReadingFolds(draftKey, undefined);
            }
            readingTail.delete(draftKey);
            const projectScope = makeProjectScopeKey(host, project);
            if (activeTempByProject.get(projectScope) === initialCascade) {
              activeTempByProject.delete(projectScope);
            }
            setConversationNavigation(({ locations, index }) =>
              migrateConversationNavigation(locations, index, host, project, initialCascade, returnedCascadeId));
          }
          setChats(activeKey, {
            messages: [],
            loading: false,
            pending: false,
            stopping: false,
            approvals: [],
            diffs: [],
            liveActivities: [],
            planSteps: [],
            error: undefined,
          });
          if (selectedHost() === host && selectedPath() === project && selectedCascade() === initialCascade) {
            selectCascade(returnedCascadeId);
          }
        });
      }
      const targetCascadeId = returnedCascadeId || backendCascadeId;
      if (targetCascadeId && isPersistedApprovalCascadeId(targetCascadeId)) {
        const { effectivePolicy: latestApprovalPolicy } = resolveConversationApprovalPolicy(
          conversationApprovalOverrides(),
          host,
          targetCascadeId,
          settings().approvalPolicy,
        );
        if (latestApprovalPolicy !== sentApprovalPolicy) {
          syncConversationApprovalToLs(host, targetCascadeId, latestApprovalPolicy);
        }
      }
      void loadHistory(host, epoch);
      return true;
    } catch (error) {
      const errStr = String(error);
      if (failedDraft) {
        retainFailedComposerDraft(activeKey, failedDraft);
      }
      setPendingUserEcho(activeKey, null);
      const key = readingKeyFor(host, project, initialCascade);
      if (readingPositions.get(key)?.kind === "prompt") readingPositions.set(key, { kind: "bottom" });
      if (epochs.get(host) === epoch) {
        if (!wasPending) {
          setChats(activeKey, { pending: false, stopping: false, error: errStr });
          void diagnoseAndStoreError(activeKey, errStr);
        }
      }
      return false;
    }
  }

  async function editAndResendMessage(
    msgIndex: number,
    stepIndex: number | undefined,
    payload: ComposerSendPayload,
  ) {
    setEditingTurnIndex(null);
    const host = selectedHost();
    const project = selectedPath();
    const cascadeId = activePersistedCascade();
    const model = session().model;
    const sourceKey = makeChatKey(host, project, cascadeId);
    let activeKey = sourceKey;
    const prevMessages = chats[sourceKey]?.messages ?? [];
    const keptImages = payload.images.map((img) => ({
      index: img.index, name: img.name, mimeType: img.mimeType, dataUrl: img.previewUrl,
    }));
    const trimmed =
      payload.text.trim() ||
      (keptImages.length > 0 ? keptImages.map((img) => `[Image #${img.index}]`).join(" ") : "");
    if (!host || !cascadeId || (!trimmed && keptImages.length === 0)) return;
    const failedEdit = snapshotComposerDraft(makeUid("failed-draft"), payload);
    if (!model || stepIndex == null || isResending(sourceKey) || chats[activeKey]?.pending) {
      retainFailedComposerDraft(activeKey, failedEdit);
      return;
    }

    const imagePayload = payload.images
      .filter((img) => img.base64.length > 0)
      .map(({ name, mimeType, base64 }) => ({ name, mimeType, base64 }));

    const epoch = epochs.get(host);
    // The subscription may report idle before the edit command has sent its prompt.
    activeResends.set(sourceKey, {
      targetStarted: false,
      prevYouCount: prevMessages.filter((m) => m.role === "you").length,
      sawLiveRunning: false,
    });
    setResendingKeys((keys) => new Set([...keys, sourceKey]));
    // Keep the source transcript intact until the server confirms where the edit runs.
    setChats(sourceKey, { pending: true, stopping: false, error: undefined, lastErrorDiagnosis: null });
    void releaseBrowserHumanTakeoverForSession(sourceKey);
    let targetStarted = false;
    let finalCascadeId = cascadeId;
    let wasCancelled = false;
    let lastReplyText = "";
    let succeeded = false;
    let refreshAfterResend = false;
    const { effectivePolicy: sentApprovalPolicy } = resolveConversationApprovalPolicy(
      conversationApprovalOverrides(),
      host,
      cascadeId,
      settings().approvalPolicy,
    );

    function startEditTarget(id: string) {
      if (targetStarted) return;
      targetStarted = true;
      finalCascadeId = id;
      if (id && id !== cascadeId) {
        copyConversationApproval(host, cascadeId, id);
      }
      if (id && isPersistedApprovalCascadeId(id)) {
        const { effectivePolicy: latestApprovalPolicy } = resolveConversationApprovalPolicy(
          conversationApprovalOverrides(),
          host,
          id,
          settings().approvalPolicy,
        );
        if (latestApprovalPolicy !== sentApprovalPolicy) {
          syncConversationApprovalToLs(host, id, latestApprovalPolicy);
        }
      }
      const nextKey = makeChatKey(host, project, id);
      const showTarget = chatKey() === sourceKey;
      const fresh = stepIndex === 0 && id !== cascadeId;
      const prefix = fresh ? [] : prevMessages.slice(0, msgIndex);
      const messages: Message[] = [
        ...prefix,
        { role: "you", stepIndex: fresh ? 0 : stepIndex, text: trimmed, images: keptImages.length ? keptImages : undefined },
        { role: "assistant", text: "" },
      ];
      const prevYouCount = prefix.filter((m) => m.role === "you").length;
      if (nextKey !== sourceKey) activeResends.delete(sourceKey);
      activeResends.set(nextKey, {
        targetStarted: true,
        prevYouCount,
        sawLiveRunning: false,
      });
      batch(() => {
        if (nextKey !== sourceKey) setResendingKeys((keys) => new Set([...keys, nextKey]));
        if (nextKey !== sourceKey) setChats(sourceKey, { pending: false, stopping: false });
        activeKey = nextKey;
        setChats(activeKey, {
          cascadeId: id,
          messages,
          loading: false,
          pending: true,
          stopping: false,
          error: undefined,
          lastErrorDiagnosis: null,
          approvals: [],
          liveActivities: [],
          lastActivityAt: Date.now(),
        });
        startPromptFollow(activeKey);
        if (showTarget && id !== cascadeId) selectCascade(id);
      });
      if (chatKey() === activeKey) scroll();
    }

    const channel = new Channel<ChatEvent>();
    channel.onmessage = (event) => {
      if (epochs.get(host) !== epoch) return;
      if (event.type === "started") {
        startEditTarget(event.cascadeId);
        return;
      }
      if (!targetStarted) return;
      setChats(activeKey, "lastActivityAt", Date.now());
      switch (event.type) {
        case "reply":
          lastReplyText = event.text;
          applyStreamingAssistantPatch(activeKey, { text: event.text });
          break;
        case "approvals": {
          const prevApprovals = [...(chats[activeKey]?.approvals ?? [])];
          setChats(activeKey, "approvals", event.items);
          if (event.items.length > 0) {
            const { shouldNotifyManual } = enforceConversationApprovalPolicy(
              host,
              project,
              finalCascadeId,
              event.items,
              prevApprovals,
            );
            if (shouldNotifyManual) {
              notifyIfNeeded("approval", host, project, finalCascadeId);
            }
          }
          break;
        }
        case "diffs":
          setChats(activeKey, "diffs", event.items);
          return;
        case "activity":
          setChats(activeKey, "liveActivities", event.items);
          break;
        case "planSteps":
          setChats(activeKey, "planSteps", event.steps);
          break;
        case "telemetry":
          applyTelemetryEvent(activeKey, event.telemetry);
          return;
        case "cancelled":
          wasCancelled = true;
          applyStreamingAssistantPatch(activeKey, { cancelled: true });
          break;
      }
      if (chatKey() === activeKey) scroll();
    };

    try {
      const result = await invoke<EditResendResult>("edit_and_resend", {
        host,
        cascadeId,
        stepIndex,
        text: trimmed,
        model,
        project: project || null,
        images: imagePayload.length > 0 ? imagePayload : null,
        effort: selectedEffort() || null,
        approvalPolicy: sentApprovalPolicy,
        channel,
      });
      if (epochs.get(host) === epoch && result.cascadeId) {
        succeeded = true;
        startEditTarget(result.cascadeId);
        void loadHistory(host, epoch, true);
        if (result.strategy === "recreate" && !wasCancelled) showToast(zh.editResentInNewConversation, "success");
        if (!wasCancelled) {
          notifyIfNeeded("finished", host, project, finalCascadeId, extractNextButtons(lastReplyText).body);
        }
      }
    } catch (error) {
      const errStr = String(error);
      retainFailedComposerDraft(sourceKey, failedEdit);
      if (epochs.get(host) === epoch) {
        setChats(activeKey, "error", errStr);
        void diagnoseAndStoreError(activeKey, errStr);
        if (targetStarted && activeKey === sourceKey && chatKey() === sourceKey) {
          refreshAfterResend = true;
        } else if (activeKey !== sourceKey) {
          void loadHistory(host, epoch, true);
          showToast(zh.editResendFailedInNewConversation, "error", {
            label: zh.returnToOriginalConversation,
            run: () => openInWorkspace(host, project, cascadeId),
          });
        }
      }
    } finally {
      const finishedGuard = activeResends.get(activeKey);
      activeResends.delete(sourceKey);
      activeResends.delete(activeKey);
      batch(() => {
        if (epochs.get(host) === epoch) setChats(activeKey, { pending: false, stopping: false, approvals: [] });
        setResendingKeys((keys) => {
          const next = new Set(keys);
          next.delete(sourceKey);
          next.delete(activeKey);
          return next;
        });
      });
      if (epochs.get(host) === epoch) {
        if ((refreshAfterResend || (succeeded && finishedGuard && !finishedGuard.sawLiveRunning)) && chatKey() === activeKey) {
          setConversationRefresh((revision) => revision + 1);
        }
        if (project) {
          void refreshGitStatus(host, project);
          if ((chats[activeKey]?.diffs?.length ?? 0) > 0) {
            invalidateFileCandidates(host, project);
          }
        }
        void refreshHostQuota(host);
        if (chatKey() === activeKey) scroll();
      }
    }
  }

  async function stopBackgroundTasks() {
    if (stoppingBgTasks()) return;
    const host = selectedHost();
    const project = selectedPath();
    const key = chatKey();
    const cascadeId = activePersistedCascade() || null;
    const runningCount = activeBackgroundTasks().runningCount;
    if (!host || runningCount <= 0) return;

    if (runningCount > 1) {
      const confirmed = await askConfirm({
        title: backgroundTasksText.stopConfirmTitle,
        message: backgroundTasksText.stopConfirmMessage(runningCount),
        confirmLabel: backgroundTasksText.stopConfirmAction,
        tone: "danger",
      });
      if (!confirmed) return;
    }

    const epoch = epochs.get(host);
    setStoppingBgTasks(true);
    try {
      await invoke("cancel_chat", { host, project, cascadeId });
      void loadHistory(host, epoch, true);
      if (cascadeId) {
        const syncAfterStop = async (): Promise<boolean> => {
          if (epochs.get(host) !== epoch) return true;
          try {
            const loaded = await invoke<LoadedConversationResponse>("load_conversation", {
              host,
              cascadeId,
            });
            if (epochs.get(host) !== epoch) return true;
            const prev = chats[key];
            if (prev && !prev.pending && Array.isArray(loaded.messages)) {
              const merged = reconcileSnapshotMessages(prev.messages, loaded.messages);
              setChats(key, "messages", merged);
              return summarizeSessionBackgroundTasks(merged).runningCount === 0;
            }
          } catch {
            // Fall back to subscription stream refresh
          }
          return false;
        };
        const settled = await syncAfterStop();
        if (!settled) {
          window.setTimeout(() => {
            void syncAfterStop();
            void loadHistory(host, epoch, true);
          }, 700);
        }
      }
    } catch (error) {
      if (epochs.get(host) === epoch && chats[key]) {
        setChats(key, "error", `${backgroundTasksText.stopErrorPrefix}${String(error)}`);
      }
    } finally {
      setStoppingBgTasks(false);
    }
  }
  async function stopChat() {
    const key = chatKey();
    const currentChat = chats[key];
    if (!currentChat?.pending || currentChat.stopping) return;
    const host = selectedHost();
    const project = selectedPath();
    const epoch = epochs.get(host);
    const messageCount = currentChat.messages.length;
    setChats(key, { stopping: true, error: undefined });
    try {
      await invoke("cancel_chat", { host, project, cascadeId: activePersistedCascade() || null });
    } catch (error) {
      if (epochs.get(host) === epoch && chats[key]?.messages.length === messageCount && chats[key].pending) {
        setChats(key, { stopping: false, error: `${reviewText.chat.stopError}：${String(error)}` });
      }
    }
  }

  // Derived Composer Footer Status & Workbench Props
  const activeProjectScope = createMemo(() => makeProjectScopeKey(selectedHost(), selectedPath()));

  function fileCandidateScope(host: string, path: string, workspaceId?: string) {
    if (!host || !path) return;
    const list = hostWorkspaces(host);
    const ws =
      (workspaceId ? list.find((w) => w.id === workspaceId) : undefined) ??
      list.find((w) => normalizePath(w.primaryPath) === normalizePath(path)) ??
      list.find((w) => w.paths.some((p) => normalizePath(p) === normalizePath(path)));
    if (ws) {
      return {
        host,
        project: ws.primaryPath,
        ...(ws.paths.length > 1 ? { roots: ws.paths } : {}),
      };
    }
    const project = projectPaths(host).find((item) => normalizePath(item) === normalizePath(path));
    if (project) return { host, project };
  }

  function invalidateFileCandidates(host: string, path: string) {
    const scope = fileCandidateScope(host, path, host === selectedHost() ? selectedWorkspaceId() : undefined);
    if (scope) fileCandidates.invalidate(scope);
  }

  const activeFileCandidateScope = createMemo(() =>
    fileCandidateScope(selectedHost(), selectedPath(), activeWorkspace()?.id),
  );
  const activeMentionConversations = createMemo<readonly MentionConversationItem[]>(() => {
    const host = selectedHost();
    const currentId = activePersistedCascade();
    return hostHistory(host)
      .items.filter((item) => !item.archived && item.cascadeId !== currentId)
      .map((item) => {
        const primaryPath = item.workspacePaths[0] ?? "";
        const projectName = primaryPath
          ? (projectAliasFor(host, primaryPath) ??
            primaryPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ??
            primaryPath)
          : undefined;
        return {
          cascadeId: item.cascadeId,
          title: item.title || item.cascadeId.slice(0, 8),
          projectName,
        };
      });
  });
  const activeRecentFiles = createMemo<readonly string[]>(() => recentFilesByProject[activeProjectScope()] ?? []);
  const activeConversationSummary = createMemo(() => {
    const cid = activePersistedCascade();
    if (!cid) return undefined;
    return hostHistory(selectedHost()).items.find((item) => item.cascadeId === cid);
  });

  const activeSwarmBadge = createMemo(() => {
    if (session().phase !== "online") return null;
    return activeConversationSummary()?.swarm ?? null;
  });

  const activeBackgroundTasks = createMemo(() =>
    summarizeSessionBackgroundTasks(chat()?.messages),
  );

  function recordTerminalDetectedServers(
    items: Array<{ url: string; port: number; label?: string }>,
  ) {
    if (!items || items.length === 0) return;
    const scope = activeProjectScope() || hostKey(selectedHost()) || "local";
    setTerminalServersByScope((prev) => ({
      ...prev,
      [scope]: mergeDetectedLocalServers(prev[scope] ?? [], items, "terminal"),
    }));
  }

  const detectedLocalServers = createMemo<DetectedLocalServer[]>(() => {
    const scope = activeProjectScope() || hostKey(selectedHost()) || "local";
    let merged: DetectedLocalServer[] = terminalServersByScope()[scope] ?? [];
    const bgTasks = activeBackgroundTasks().tasks;
    for (let i = bgTasks.length - 1; i >= 0; i -= 1) {
      const task = bgTasks[i];
      const text = [task.command, task.output].filter(Boolean).join("\n");
      if (!text) continue;
      const found = extractLocalServerUrls(text);
      if (found.length > 0) {
        merged = mergeDetectedLocalServers(merged, found, "task");
      }
    }
    return merged;
  });

  const activeSlashCommands = createMemo<readonly SlashCommandItem[]>(
    () => slashCommandsByScope[activeProjectScope()] ?? slashCommandsByScope[makeProjectScopeKey(selectedHost(), "")] ?? [],
  );

  const activeGitSummary = createMemo<GitStatusSummary | null>(() => gitSummaryByProject[activeProjectScope()] ?? null);
  const activeGitDirtyCount = createMemo(() => {
    const s = activeGitSummary();
    if (!s || !s.isRepo) return 0;
    return s.staged.length + s.unstaged.length + s.untracked.length;
  });

  const activeDiagnosticsErrorCount = createMemo(() => {
    let count = 0;
    const c = chat();
    if (c?.lastErrorDiagnosis || c?.error) count += 1;
    if (session().error) count += 1;
    return count;
  });

  const composerGitStatus = createMemo<ComposerGitStatus | null>(() => {
    const s = activeGitSummary();
    if (!s || !s.isRepo || !s.branch) return null;
    return {
      branch: s.branch,
      added: s.additions,
      removed: s.deletions,
      dirtyCount: s.staged.length + s.unstaged.length + s.untracked.length,
    };
  });

  const composerQuotaStatus = createMemo<ComposerQuotaSummary | null>(() => {
    const q = quotaByHost[hostKey(selectedHost())];
    const s = session();
    const modelId = s.model ?? "";
    const modelLabel = (s.models ?? []).find((m) => m.id === modelId)?.label ?? "";
    const selectedModelHint = [modelId, modelLabel].filter(Boolean).join(" ");
    return buildComposerQuotaSummary(q, selectedModelHint);
  });

  const composerContextStatus = createMemo<ComposerContextStatus | null>(() => {
    const tel = chat()?.telemetry;
    if (!tel || tel.contextTokens == null || tel.contextLimit == null || tel.contextLimit <= 0) return null;
    return {
      usedTokens: tel.contextTokens,
      limitTokens: tel.contextLimit,
      tokenGroups: tel.tokenGroups,
    };
  });

  const composerCacheStatus = createMemo<ComposerCacheStatus | null>(() => {
    const tel = chat()?.telemetry;
    const activeModel = session().model ?? "";
    const defaultWinMs = defaultModelCacheWindowMs(activeModel);
    const dbObs = computeConversationCacheObservation(
      usageDashboardByHost[hostKey(selectedHost())]?.requests,
      activePersistedCascade(),
      activeModel,
    );
    const telExp = tel?.cacheExpiresAt ?? null;
    const dbExp = dbObs?.expiresAtMs ?? null;
    const keepaliveEnabled = Boolean(settings().cacheKeepaliveEnabled);

    if (dbObs && (telExp == null || dbExp! >= telExp)) {
      return {
        expiresAtMs: dbObs.expiresAtMs,
        windowMs: dbObs.windowMs,
        hitRate: dbObs.hitRate ?? tel?.cacheHitRate ?? null,
        cachedTokens: dbObs.cachedTokens,
        totalInputTokens: dbObs.totalInputTokens,
        model: dbObs.model,
        keepaliveEnabled,
      };
    }
    if (tel && (telExp != null || tel.cacheHitRate != null)) {
      return {
        expiresAtMs: telExp,
        windowMs: defaultWinMs,
        hitRate: tel.cacheHitRate ?? dbObs?.hitRate ?? null,
        cachedTokens: dbObs?.cachedTokens ?? null,
        totalInputTokens: dbObs?.totalInputTokens ?? null,
        model: activeModel || dbObs?.model || null,
        keepaliveEnabled,
      };
    }
    if (dbObs) {
      return {
        expiresAtMs: dbObs.expiresAtMs,
        windowMs: dbObs.windowMs,
        hitRate: dbObs.hitRate,
        cachedTokens: dbObs.cachedTokens,
        totalInputTokens: dbObs.totalInputTokens,
        model: dbObs.model,
        keepaliveEnabled,
      };
    }
    return null;
  });

  const composerLsMemoryStatus = createMemo<ComposerLsMemoryStatus | null>(() => {
    const info = lsMemoryByHost[hostKey(selectedHost())];
    if (!info || info.rssBytes <= 0) return null;
    return {
      rssBytes: info.rssBytes,
      pid: info.pid ?? null,
      version: info.version,
      processName: info.processName,
    };
  });

  // Safety net: automatically drain queued messages whenever the active chat settles to idle
  // (covers reconnects or missed running->idle edges so items never get stranded in the queue).
  createEffect(() => {
    const key = chatKey();
    const host = selectedHost();
    const project = selectedPath();
    const cid = selectedCascade();
    const c = chat();
    if (
      !key ||
      !host ||
      !ready() ||
      c?.pending ||
      c?.loading ||
      c?.error ||
      c?.lastErrorDiagnosis
    ) {
      return;
    }
    const lastMsg = c?.messages?.[c.messages.length - 1];
    if (lastMsg?.cancelled) return;
    void dispatchQueuedMessage(key, host, project, cid, true);
  });

  const awaitingApproval = createMemo(() => (chat()?.approvals?.length ?? 0) > 0);

  const activeStallHint = createMemo<ComposerStallHint | null>(() => {
    if (chatHydrating()) return null;
    const c = chat();
    if (!c?.pending || c.loading || !c.lastActivityAt || (c.approvals?.length ?? 0) > 0) return null;
    // Do not warn about stalling while a background command task is actively running
    const hasRunningBgTask = (c.messages ?? []).some((m) =>
      (m.segments ?? []).some((seg) => seg.kind === "task" && seg.status === "running"),
    );
    if (hasRunningBgTask) return null;
    const thresholdMin = settings().stallHintMinutes ?? 5;
    if (thresholdMin <= 0) return null;
    const lastTs = c.lastActivityAt ?? stallNowMs();
    const elapsedSeconds = Math.max(0, Math.floor((stallNowMs() - lastTs) / 1000));
    if (elapsedSeconds < thresholdMin * 60) return null;
    const mem = lsMemoryByHost[hostKey(selectedHost())];
    const diagnosticsText = [
      `Host: ${selectedHost()} (${current()?.label ?? ""})`,
      `Project: ${selectedPath()}`,
      `CascadeId: ${activePersistedCascade() || "(new)"}`,
      `Model: ${session().model ?? ""}`,
      `LS Version: ${session().languageServerVersion ?? "unknown"}`,
      `LS Memory: ${mem ? formatBytes(mem.rssBytes) : "unknown"}`,
      `Stalled For: ${elapsedSeconds}s`,
    ].join("\n");
    return {
      elapsedSeconds,
      message: zh.activeStallHintMessage(thresholdMin),
      diagnosticsText,
    };
  });

  const activeBtwThreads = createMemo<readonly ManagedBtwThread[]>(() => btwThreads[chatKey()] ?? []);

  // --- LS 2.43.0 Native Reply Suggestion Fallback (strictly behind inline [next-button:...]) ---
  const activeReplySuggestionContext = createMemo(() => {
    const c = chat();
    const key = chatKey();
    const host = selectedHost();
    const cascadeId = activePersistedCascade();
    const phase = host ? sessions[hostKey(host)]?.phase : undefined;
    const msgs = c?.messages ?? [];
    const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
    const source = normalizeReplySuggestionSource(settings().replySuggestionSource);
    const inline =
      settings().showReplySuggestions !== false &&
      c &&
      !c.pending &&
      !isResending(key) &&
      lastMsg?.role === "assistant" &&
      lastMsg.text
        ? extractNextButtons(lastMsg.text, false).suggestions
        : [];
    const cacheKey =
      host && cascadeId ? buildNativeSuggestionCacheKey(host, cascadeId, msgs.length, lastMsg?.stepIndex) : "";
    return { c, key, host, cascadeId, phase, msgs, lastMsg, inline, cacheKey, source };
  });

  createEffect(() => {
    void nativeSuggestionRetryTick();
    const ctx = activeReplySuggestionContext();
    if (ctx.phase !== "online") return;
    const cache = nativeSuggestionCache();
    if (
      !shouldFetchNativeSuggestion({
        showReplySuggestions: settings().showReplySuggestions !== false,
        source: ctx.source,
        inlineSuggestions: ctx.inline,
        pending: Boolean(ctx.c?.pending),
        resending: isResending(ctx.key),
        host: ctx.host,
        cascadeId: ctx.cascadeId,
        lastMessageRole: ctx.lastMsg?.role,
        lastMessageText: ctx.lastMsg?.text,
        unsupportedHosts: nativeSuggestionUnsupportedHosts(),
        cacheKey: ctx.cacheKey,
        hasCachedValue: Object.prototype.hasOwnProperty.call(cache, ctx.cacheKey),
        inFlightKeys: nativeSuggestionInFlight,
      })
    ) {
      return;
    }

    const reqSnapshot = {
      chatKey: ctx.key,
      messageCount: ctx.msgs.length,
      pending: false,
      resending: false,
      cascadeId: ctx.cascadeId,
      lastStepIndex: ctx.lastMsg?.stepIndex,
    };
    nativeSuggestionInFlight.add(ctx.cacheKey);
    void invoke<SuggestedUserInputResult>("get_suggested_user_input", {
      host: ctx.host,
      cascadeId: ctx.cascadeId,
    })
      .then((res) => {
        setNativeSuggestionUnsupportedHosts((prev) => recordNativeSuggestionSupport(prev, ctx.host, res.supported));
        if (!res.supported) return;
        const cur = activeReplySuggestionContext();
        if (
          isStaleNativeSuggestionResponse(reqSnapshot, {
            chatKey: cur.key,
            messageCount: cur.msgs.length,
            pending: Boolean(cur.c?.pending),
            resending: isResending(cur.key),
            cascadeId: cur.cascadeId,
            lastStepIndex: cur.lastMsg?.stepIndex,
          })
        ) {
          return;
        }
        const items = parseNativeSuggestedUserInput(res.suggestedUserInput);
        if (items.length === 0 && res.stepIndex < 0 && !nativeSuggestionRetried.has(ctx.cacheKey)) {
          nativeSuggestionRetried.add(ctx.cacheKey);
          window.setTimeout(() => {
            setNativeSuggestionRetryTick((n) => n + 1);
          }, 1200);
          return;
        }
        setNativeSuggestionCache((prev) => ({ ...prev, [ctx.cacheKey]: items }));
      })
      .catch((err) => {
        console.warn("[replySuggestions] get_suggested_user_input failed:", err);
      })
      .finally(() => {
        nativeSuggestionInFlight.delete(ctx.cacheKey);
      });
  });

  const activeReplySuggestions = createMemo(() => {
    const ctx = activeReplySuggestionContext();
    const enabled =
      settings().showReplySuggestions !== false &&
      Boolean(ctx.c) &&
      !ctx.c?.pending &&
      !isResending(ctx.key) &&
      ctx.lastMsg?.role === "assistant" &&
      Boolean(ctx.lastMsg?.text);
    return resolveReplySuggestions({
      enabled,
      source: ctx.source,
      inlineSuggestions: ctx.inline,
      nativeSuggestions: ctx.cacheKey ? (nativeSuggestionCache()[ctx.cacheKey] ?? []) : [],
    });
  });

  // --- Phase 2.3: Single-layer Subagent Slide View (non-stacking, race-safe) ---
  // (activeSubagent & subagentScrollEl signals are hoisted near top state to avoid createMemo TDZ)
  let subagentLoadSeq = 0;

  function closeSubagentLayer() {
    subagentLoadSeq += 1;
    setActiveSubagent(null);
  }

  // Auto-reset SubagentLayer whenever active host / project / main conversation changes
  createEffect(
    on(
      () => [selectedHost(), selectedPath(), selectedCascade()] as const,
      () => {
        subagentLoadSeq += 1;
        setActiveSubagent(null);
      },
      { defer: true },
    ),
  );

  async function loadSubagentData(initial: ActiveSubagentView) {
    const seq = ++subagentLoadSeq;
    setActiveSubagent(initial);

    const applyUpdate = (patch: Partial<ActiveSubagentView>) => {
      if (seq !== subagentLoadSeq) return;
      setActiveSubagent((prev) => (prev && prev.id === initial.id ? { ...prev, ...patch } : prev));
    };

    const fallbackDetail = initial.fallbackDetail?.trim() || null;

    // Path A: Side-effect-free load_conversation (strictly omits `project` so main session is untouched)
    if (initial.cascadeId && initial.host) {
      try {
        const loaded = await invoke<LoadedConversationResponse>("load_conversation", {
          host: initial.host,
          cascadeId: initial.cascadeId,
        });
        if (seq !== subagentLoadSeq) return;
        const knownConv = hostHistory(initial.host).items.find((it) => it.cascadeId === initial.cascadeId);
        const resolvedTitle =
          initial.title && initial.title !== initial.cascadeId
            ? initial.title
            : knownConv?.title?.trim() || initial.title || subagentLayerText.defaultTitle;
        applyUpdate({
          title: resolvedTitle,
          status: loaded.status || initial.status || "done",
          messages: loaded.messages ?? [],
          transcriptEntries: [],
          loading: false,
          error: null,
        });
        return;
      } catch (err) {
        if (seq !== subagentLoadSeq) return;
        if (!initial.swarmMember) {
          if (fallbackDetail) {
            applyUpdate({ loading: false, error: null });
          } else {
            applyUpdate({
              loading: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
      }
    }

    // Path B: Swarm member transcript lookup (by member id or name)
    if (initial.swarmMember && initial.host && initial.project) {
      try {
        type SwarmBoardMember = {
          id: string;
          name?: string | null;
          status?: string | null;
          model?: string | null;
          brief?: string | null;
        };
        const scope = {
          host: initial.host,
          project: initial.project,
          cascadeId: initial.parentCascadeId || null,
        };
        let memberId = initial.swarmMember;
        let matchedMember: SwarmBoardMember | undefined;
        try {
          const snapshot = await invoke<{ members?: SwarmBoardMember[] }>("swarm_snapshot", scope);
          if (seq !== subagentLoadSeq) return;
          const needle = initial.swarmMember.trim().toLowerCase();
          matchedMember = (snapshot.members ?? []).find(
            (m) =>
              m.id.trim().toLowerCase() === needle ||
              (m.name ?? "").trim().toLowerCase() === needle,
          );
          if (matchedMember) {
            memberId = matchedMember.id;
          }
        } catch {
          // Ignore snapshot lookup failure and fall through to direct transcript / detail fallback
        }

        const entries = await invoke<SwarmTranscriptEntry[]>("swarm_transcript", {
          ...scope,
          member: memberId,
        });
        if (seq !== subagentLoadSeq) return;
        const memberBrief = matchedMember?.brief?.trim() || null;
        applyUpdate({
          title: matchedMember?.name?.trim() || initial.title,
          status: matchedMember?.status || initial.status,
          model: matchedMember?.model || initial.model,
          fallbackDetail: fallbackDetail || memberBrief,
          transcriptEntries: entries ?? [],
          loading: false,
          error: null,
        });
        return;
      } catch (err) {
        if (seq !== subagentLoadSeq) return;
        if (fallbackDetail) {
          applyUpdate({ loading: false, error: null });
        } else {
          applyUpdate({
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
    }

    // Path C: Detail-only read-only fallback (never blank / never crashes)
    applyUpdate({ loading: false, error: null });
  }

  function openSubagentFromInfo(info: SubagentOpenInfo) {
    const host = selectedHost();
    const project = selectedPath();
    const parentCascadeId = activePersistedCascade();
    const rawId = info.id?.trim() || "";
    const detailCascadeId = extractConversationIdFromDetail(info.detail);
    const cascadeId = isLikelyCascadeId(rawId) ? rawId : detailCascadeId;
    const swarmMember = !cascadeId ? rawId || info.title.trim() || null : null;
    const title = info.title.trim() || rawId || subagentLayerText.defaultTitle;
    const uniqueId = cascadeId
      ? `conv:${cascadeId}`
      : swarmMember
        ? `member:${swarmMember}`
        : `detail:${info.source}:${title}`;
    const needsFetch = Boolean((cascadeId && host) || (swarmMember && host && project));

    void loadSubagentData({
      id: uniqueId,
      title,
      host,
      project,
      parentCascadeId,
      cascadeId,
      swarmMember,
      fallbackDetail: info.detail ?? null,
      loading: needsFetch,
      error: null,
      messages: [],
      transcriptEntries: [],
    });
  }

  function openSubagentConversation(cascadeId: string, titleHint?: string) {
    const cid = cascadeId.trim();
    if (!cid) return;
    const host = selectedHost();
    const project = selectedPath();
    const parentCascadeId = activePersistedCascade();
    const known = host ? hostHistory(host).items.find((it) => it.cascadeId === cid) : undefined;
    const title = titleHint?.trim() || known?.title?.trim() || zh.convTitle2(cid.slice(0, 8));

    void loadSubagentData({
      id: `conv:${cid}`,
      title,
      status: known?.status,
      host,
      project,
      parentCascadeId,
      cascadeId: cid,
      swarmMember: null,
      fallbackDetail: null,
      loading: Boolean(host),
      error: null,
      messages: [],
      transcriptEntries: [],
    });
  }

  function retryActiveSubagent() {
    const cur = activeSubagent();
    if (!cur) return;
    void loadSubagentData({
      ...cur,
      loading: true,
      error: null,
    });
  }

  const activeModelDisplayLabel = createMemo(() => {
    const s = session();
    const modelId = s.model?.trim() ?? "";
    if (!modelId) return null;
    return (s.models ?? []).find((m) => m.id === modelId)?.label ?? modelId;
  });

  const chatFindContentVersion = createMemo(() => {
    const c = chat();
    const msgs = c?.messages ?? [];
    const lastLen = msgs.length > 0 ? msgs[msgs.length - 1].text.length : 0;
    const sub = activeSubagent();
    const subSig = sub
      ? `:sub:${sub.id}:${sub.messages.length}:${sub.transcriptEntries.length}:${sub.loading ? 1 : 0}`
      : "";
    const range = virtualRange();
    return `${chatKey()}:${msgs.length}:${lastLen}:${range.startIndex}:${range.endIndex}${subSig}`;
  });

  const matchingGitDiffPreview = createMemo(() => {
    const preview = gitDiffPreview();
    if (!preview) return null;
    if (preview.host === selectedHost() && normalizePath(preview.project) === normalizePath(selectedPath())) {
      return preview.item;
    }
    return null;
  });

  const effectiveDiffItems = createMemo<FileDiffItem[]>(() => {
    const agentDiffs = chat()?.diffs ?? [];
    const preview = matchingGitDiffPreview();
    if (!preview) return agentDiffs;
    if (agentDiffs.some((d) => d.path === preview.path)) return agentDiffs;
    return [preview, ...agentDiffs];
  });

  const activeGitTabBadgeCount = createMemo(() =>
    resolveGitWorkbenchBadgeCount(activeGitDirtyCount(), effectiveDiffItems().length),
  );

  // An empty new conversation has nothing to review: fold the Changes view away
  // and bring it back once the agent produces changes (never disturb active Git repo work).
  let panelAutoCollapsed = false;
  createEffect(() => {
    const c = chat();
    const diffCount = effectiveDiffItems().length;
    const dirtyCount = activeGitDirtyCount();
    const emptyNewChat = c
      ? !c.loading && c.messages.length === 0 && !c.pending
      : (isConfiguredProject() || Boolean(selectedCascade())) && !activePersistedCascade();
    if (
      shouldAutoCollapseGitPanel({
        workspaceMode: workspaceMode(),
        activeTab: tab(),
        gitSubTab: gitSubTab(),
        sessionDiffCount: diffCount,
        gitDirtyCount: dirtyCount,
        isEmptyNewChat: emptyNewChat,
      })
    ) {
      if (untrack(inspector)) {
        setInspector(false);
        panelAutoCollapsed = true;
      }
    } else if (diffCount > 0 && panelAutoCollapsed) {
      panelAutoCollapsed = false;
      setGitSubTab("changes");
      setInspector(true);
    }
  });

  createEffect(() => {
    pluginEventBus.emit("workspace.changed", {
      host: selectedHost(),
      projectPath: selectedPath(),
    });
  });

  createEffect(() => {
    if (view() === "plugin") {
      const key = activePluginViewKey();
      if (!key || !pluginHost.getViewEntry(key)) {
        setView("workspace");
      }
    }
  });

  return (
    <div class="app-root">
      <div class="ag-wallpaper-slot" aria-hidden="true">
        <SlotHost slotId="wallpaper" />
      </div>
      <div
        ref={shellRef}
        class="shell"
        classList={{
          "workspace-layout": view() === "workspace",
          "compact-rail-open": compactRailOpen(),
          "rail-collapsed": railCollapsed(),
        }}
        style={{ "--rail-width": `${railWidth()}px` }}
      >
        <aside
          ref={workspaceRail}
          class="rail"
          classList={{ "is-collapsed": railCollapsed() }}
          id="workspace-rail"
          tabIndex={-1}
          aria-hidden={railCollapsed() || undefined}
          inert={railCollapsed()}
          onKeyDown={(event) => {
            if (!compactRailOpen() || !event.currentTarget.contains(event.target) || isCompositionKey(event)) return;
            if (event.key === "Escape") {
              event.stopPropagation();
              closeCompactRail();
            } else {
              trapOverlayTab(event, event.currentTarget);
            }
          }}
        >
          <div class="rail-inner">
          <div class="brand" data-tauri-drag-region={macDragRegion()}>
            <OrbitMark />
            <strong>{t.brand.name}</strong>
          </div>
          <div class="rail-tools">
            <div class="rail-action-row">
              <button class="new-chat-btn" disabled={!canStartNewChat()} onClick={() => startNewChat()}>
                <Plus size={15} />
                <span>{t.sidebar.newChat}</span>
              </button>
              <button
                ref={openProjectButton}
                class="open-project-btn"
                title={ui("openProject")}
                aria-label={ui("openProject")}
                disabled={!current()}
                onClick={() => showAdd(selectedHost())}
              >
                <FolderPlus size={15} />
              </button>
            </div>
            <div class="search-box">
              <Search size={14} />
              <input
                aria-label={ui("searchLabel")}
                placeholder={ui("searchPlaceholder")}
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
              <Show when={query()}>
                <button class="icon" aria-label={ui("clearSearch")} onClick={() => setQuery("")}>
                  <X size={13} />
                </button>
              </Show>
            </div>
          </div>
          <div class="rail-head">
            <span>{t.sidebar.clients}</span>
            <div class="rail-head-actions">
              <button
                class="icon"
                title={t.sidebar.addSshHost}
                aria-label={t.sidebar.addSshHost}
                onClick={openAddSshModal}
              >
                <Plus size={14} />
              </button>
              <button
                class="icon"
                title={t.sidebar.reloadClients}
                aria-label={t.sidebar.reloadClients}
                onClick={() => void refresh()}
              >
                <RefreshCw size={13} />
              </button>
            </div>
          </div>
          <div class="host-list">
            <Show when={!importError()} fallback={<p class="rail-note">{importError()}</p>}>
              <Show
                when={hosts().length}
                fallback={
                  <div class="rail-empty">
                    <p class="rail-note">{t.sidebar.noHostsHint}</p>
                    <button type="button" class="secondary compact" onClick={() => openSettings()}>
                      <Settings size={12} />
                      {t.empty.openSettings}
                    </button>
                  </div>
                }
              >
                <For each={visibleHosts()}>
                  {(host) => {
                    const hostOnline = () => sessions[hostKey(host.alias)]?.phase === "online";
                    const unmapped = () =>
                      unmappedConversations(host.alias).filter(
                        (conv) =>
                          matches(host.label) ||
                          matches(host.alias) ||
                          matches(conv.title) ||
                          conv.workspacePaths.some(matches),
                      );
                    return (
                      <div class="host-group">
                        <div
                          class="host-row"
                          classList={{
                            chosen: view() === "workspace" && selectedHost() === host.alias && !selectedPath(),
                          }}
                        >
                          <button
                            class="icon caret"
                            aria-label={ui(collapsed[hostKey(host.alias)] ? "expandHost" : "collapseHost", {
                              host: host.label,
                            })}
                            aria-expanded={!collapsed[hostKey(host.alias)]}
                            onClick={() => setCollapsed(hostKey(host.alias), !collapsed[hostKey(host.alias)])}
                          >
                            <ChevronRight
                              size={13}
                              class="caret-icon"
                              classList={{ open: !collapsed[hostKey(host.alias)] }}
                            />
                          </button>
                          <button class="host-name" title={host.label} onClick={() => openInWorkspace(host.alias)}>
                            <span class={"status-dot " + (sessions[hostKey(host.alias)]?.phase ?? "offline")} />
                            <span class={`host-kind-glyph kind-${host.kind}`}>
                              <HostKindIcon kind={host.kind} size={13} />
                            </span>
                            <span class="host-label">{host.label}</span>
                            <Show when={hostKindLabel(host.kind) !== host.label}>
                              <span class={`kind-pill compact kind-${host.kind}`}>{hostKindLabel(host.kind)}</span>
                            </Show>
                          </button>
                          <HostAvatarBadge
                            hostLabel={host.label}
                            online={hostOnline()}
                            quota={quotaByHost[hostKey(host.alias)]}
                            onHoverSync={() => ensureHostQuotaFresh(host.alias)}
                          />
                          <button
                            class="icon host-add-btn"
                            title={t.sidebar.addProjectFolder}
                            aria-label={t.sidebar.addProjectTo(host.label)}
                            onClick={() => showAdd(host.alias)}
                          >
                            <Plus size={14} />
                          </button>
                        </div>
                        <Show when={!collapsed[hostKey(host.alias)]}>
                          <div class="branches">
                            <ProjectSidebarTree
                              hostAlias={host.alias}
                              hostOnline={hostOnline()}
                              projects={sidebarProjectsForHost(host.alias)}
                              unmappedConversations={unmapped()}
                              archivedConversations={archivedConversationsForHost(host.alias)}
                              selectedProjectPath={
                                view() === "workspace" && selectedHost() === host.alias ? selectedPath() : null
                              }
                              selectedWorkspaceId={
                                view() === "workspace" && selectedHost() === host.alias
                                  ? (activeWorkspace()?.id ?? null)
                                  : null
                              }
                              selectedCascadeId={
                                view() === "workspace" && selectedHost() === host.alias ? activePersistedCascade() : null
                              }
                              collapsedProjects={collapsedProjectSetForHost(host.alias)}
                              conversationStatuses={conversationStatusesForHost(host.alias)}
                              conversationStatusTooltips={conversationStatusTooltipsForHost(host.alias)}
                              unreadCascadeIds={unreadCascadeSetForHost(host.alias)}
                              awaitingApprovalCascadeIds={awaitingApprovalSetForHost(host.alias)}
                              onToggleProjectCollapse={(path, wsId) => void toggleProjectCollapse(host.alias, path, wsId)}
                              onSelectProject={(path, wsId) => openInWorkspace(host.alias, path, "", wsId)}
                              onNewChatInProject={(path, wsId) => startNewChat(host.alias, path, wsId)}
                              onNewUnmappedChat={() => startNewChat(host.alias, "")}
                              onTogglePinProject={(path, nextPinned, wsId) =>
                                void togglePinProject(host.alias, path, nextPinned, wsId)
                              }
                              onRenameProjectAlias={(path, nextAlias, wsId) =>
                                void renameProjectAlias(host.alias, path, nextAlias, wsId)
                              }
                              onManageWorkspace={(project, focusAddDir) =>
                                openManageWorkspaceModal(host.alias, project, focusAddDir)
                              }
                              onSetWorkspacePrimaryDir={(wsId, dirPath) =>
                                void switchWorkspacePrimaryDir(host.alias, wsId, dirPath)
                              }
                              onCopyProjectPath={(path) =>
                                void copyText(path).then((ok) => {
                                  if (ok) showToast(zh.text, "success");
                                })
                              }
                              onRevealProjectInExplorer={(path) => void revealInExplorer(host.alias, path)}
                              onOpenProjectInExternalEditor={(path) => void openInExternalEditor(host.alias, path)}
                              onArchiveAllInProject={(_path, ids) =>
                                void batchArchiveConversations(host.alias, ids, true)
                              }
                              onHideProject={(path, wsId) => void hideProject(host.alias, path, wsId)}
                              onSelectConversation={(projectPath, conv, wsId) => {
                                closeCompactRail();
                                void resumeConversation(host.alias, projectPath, conv, true, wsId);
                              }}
                              onTogglePinConversation={(conv, nextPinned) =>
                                void setConversationPinned(host.alias, conv, nextPinned)
                              }
                              onRenameConversation={(conv, nextTitle) =>
                                void renameConversationDirect(host.alias, conv, nextTitle)
                              }
                              onArchiveConversation={(conv, nextArchived) =>
                                void setConversationArchived(host.alias, conv, nextArchived)
                              }
                              onForkConversation={(conv) =>
                                void forkConversation(host.alias, conv.cascadeId, undefined, conv.workspacePaths[0])
                              }
                              onMoveConversationToProject={(conv, targetPath, targetWsId) =>
                                void moveConversationProject(host.alias, conv, targetPath, targetWsId)
                              }
                              onCopySessionId={(conv) =>
                                void copyText(conv.cascadeId).then((ok) => {
                                  if (ok) showToast(zh.text2, "success");
                                })
                              }
                              onCopyFullMarkdown={(conv) => void copyConversationMarkdown(host.alias, conv)}
                              onDeleteConversation={(conv) => void deleteConversationDirect(host.alias, conv)}
                              onBatchArchiveConversations={(ids) =>
                                void batchArchiveConversations(host.alias, ids, true)
                              }
                              onBatchDeleteConversations={(ids) => void batchDeleteConversations(host.alias, ids)}
                              onUnarchiveAll={(ids) => void batchArchiveConversations(host.alias, ids, false)}
                              onClearArchived={(ids) => void batchDeleteConversations(host.alias, ids)}
                            />
                            <Show
                              when={
                                hostOnline() && hostHistory(host.alias).loading && !hostHistory(host.alias).items.length
                              }
                            >
                              <div class="history-status">{t.sidebar.loadingHistory}</div>
                            </Show>
                            <Show when={hostOnline() && hostHistory(host.alias).error}>
                              <div class="history-status error">{hostHistory(host.alias).error}</div>
                            </Show>
                            <Show when={!projectPaths(host.alias).length}>
                              <button class="project add" onClick={() => showAdd(host.alias)}>
                                <FolderPlus size={15} /> {t.sidebar.addProjectFolder}
                              </button>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </Show>
            </Show>
          </div>
          <Show when={hosts().length > 0 && !visibleHosts().length}>
            <p class="rail-note">{ui("noProjects")}</p>
          </Show>
          <SlotHost slotId="sidebar.section" />
          <Show when={pluginHost.views().length > 0}>
            <div class="ag-rail-plugin-views">
              <For each={pluginHost.views()}>
                {(pv) => (
                  <button
                    type="button"
                    class="ag-rail-plugin-view-btn"
                    classList={{ active: view() === "plugin" && activePluginViewKey() === pv.key }}
                    aria-current={view() === "plugin" && activePluginViewKey() === pv.key ? "page" : undefined}
                    onClick={() => {
                      setActivePluginViewKey(pv.key);
                      setView("plugin");
                    }}
                  >
                    <LayoutGrid size={13} />
                    <span>{pv.title}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
          <div class="rail-foot">
            <button
              type="button"
              class="rail-settings-btn"
              classList={{ active: view() === "settings" }}
              aria-current={view() === "settings" ? "page" : undefined}
              onClick={() => {
                if (view() === "settings") {
                  setView("workspace");
                } else {
                  openSettings();
                }
              }}
            >
              <Settings size={14} />
              <span>{t.sidebar.settings}</span>
            </button>
            <AppUpdater variant="icon" autoCheck={true} />
            <span class="version">{t.brand.version}</span>
          </div>
          </div>
        </aside>
        <Show when={view() === "workspace" && compactRailOpen()}>
          <div class="compact-rail-scrim" data-ag-overlay="fullscreen" onClick={closeCompactRail} />
        </Show>
        <div class="rail-handle">
          <ResizeHandle
            direction="horizontal"
            hidden={!railOpen() || (isCompactRail() && view() === "workspace")}
            onResize={resizeRail}
            onReset={resetRail}
            onDragStart={() => {
              railDragStart = railWidth();
              railDragDraft = railDragStart;
            }}
            onDragMove={({ totalDelta }) => {
              railDragDraft = clampNumber(railDragStart + totalDelta, 196, 360);
              shellRef?.style.setProperty("--rail-width", `${railDragDraft}px`);
            }}
            onDragEnd={() => {
              if (railDragDraft > 0 && railDragDraft !== railWidth()) {
                setRailWidth(railDragDraft);
                writeStorage(STORAGE_RAIL_WIDTH, String(railDragDraft));
              }
            }}
            ariaLabel={t.sidebar.resizeRail}
          />
        </div>

        <Show
          when={view() === "workspace"}
          fallback={
            <Show
              when={view() === "plugin"}
              fallback={
                <Show
                  when={view() === "overview"}
                  fallback={
                    <SettingsView
                  hosts={hosts()}
                  settings={settings()}
                  sessions={sessions}
                  activeHost={selectedHost()}
                  availableModels={session().models ?? []}
                  initialLsHost={settingsLsTarget()}
                  initialTab={settingsInitialTab()}
                  extensionsFocus={extensionsFocus()}
                  onConsumeExtensionsFocus={(nonce) =>
                    setExtensionsFocus((prev) => (prev && prev.nonce === nonce ? null : prev))
                  }
                  onBack={() => {
                    setExtensionsFocus(null);
                    setView("workspace");
                  }}
                  onOpenWorkspace={(alias) => openInWorkspace(alias, projectPaths(alias)[0] ?? "")}
                  onConnect={(alias, opts) => connect(alias, opts)}
                  onDisconnect={(alias) => disconnect(alias)}
                  onStopConflict={(alias, conflict) => stopOfficialConflictAndConnect(alias, conflict)}
                  onSetHostMode={(alias, mode, connectNow) => setHostDataDirMode(alias, mode, connectNow)}
                  onSetHostProxy={(alias, config) => setHostLsProxy(alias, config)}
                  stoppingConflictHost={stoppingConflictHost()}
                  onRefreshHosts={refresh}
                  onAddSshHost={openAddSshModal}
                  onEditSshHost={openEditSshModal}
                  onDeletedHost={async (alias) => {
                    clearHostConversationApprovals(alias);
                    finishDisconnect(alias);
                    await refresh();
                  }}
                  onSettingsSaved={(saved) => {
                    const prev = settings();
                    const normalized = normalizeAppSettings(saved);
                    setSettings(normalized);
                    if (prev.minimizeToTray !== normalized.minimizeToTray) {
                      void localInvoke<boolean>("set_local_minimize_to_tray", {
                        enabled: normalized.minimizeToTray,
                      }).catch(() => {});
                    }
                    if (
                      prev.replySuggestionSource !== normalized.replySuggestionSource ||
                      prev.showReplySuggestions !== normalized.showReplySuggestions
                    ) {
                      clearNativeSuggestionHostState();
                    }
                    const eff = normalized.defaultEffort;
                    if (eff === "low" || eff === "medium" || eff === "high" || eff === "xhigh") {
                      setSelectedEffort(eff);
                    }
                  }}
                  onClearComposerDrafts={clearSavedComposerDrafts}
                  onUnhideProject={(host, projectPath) => unhideProject(host, projectPath)}
                  quotaForHost={(alias) => quotaByHost[hostKey(alias)] ?? null}
                  onAccountLogin={(alias) => openAccountLogin(alias)}
                  onAccountLogout={(alias) => logoutHostAccount(alias)}
                  accountBusyHost={accountBusyHost()}
                  runWithHostKeyRetry={runWithHostKeyRetry}
                  onRemoteConnectionChanged={(connected) => void handleRemoteConnectionChanged(connected)}
                  onReconnectHost={async (alias) => {
                    await disconnect(alias);
                    await connect(alias);
                  }}
                  onLsVersionActivated={(alias, _version) => {
                    clearNativeSuggestionHostState(alias);
                    void refreshHostSessionAfterLsSwitch(alias);
                  }}
                  activeStreamCount={activeStreamCount()}
                  onOpenConversation={(host, cascadeId) => void openOrphanConversation(host, cascadeId)}
                  onLsRestarted={(host) => void handleLsRestarted(host)}
                  diagnosticsErrorCount={activeDiagnosticsErrorCount()}
                />
              }
            >
              <UsageOverview
                hosts={hosts()}
                initialHost={selectedHost() || hosts()[0]?.alias || "local"}
                isHostOnline={(alias) => sessions[hostKey(alias)]?.phase === "online"}
                quotaForHost={(alias) => quotaByHost[hostKey(alias)] ?? null}
                dashboardForHost={(alias) => usageDashboardByHost[hostKey(alias)] ?? null}
                onRefreshHostDashboard={(alias, force) => refreshHostUsageDashboard(alias, force)}
                onRefreshHostQuota={(alias) => refreshHostQuota(alias)}
                activeConversationId={activePersistedCascade() || null}
                initialSubTab={overviewInit().subTab}
                initialEventFilter={overviewInit().eventFilter}
                initialModelsMode={overviewInit().modelsMode}
                cacheKeepaliveEnabled={Boolean(settings().cacheKeepaliveEnabled)}
                autoCompactTokens={settings().autoCompactTokens ?? 0}
                onToggleCacheKeepalive={(enabled) => void patchAppSettings({ cacheKeepaliveEnabled: enabled })}
                onChangeAutoCompactTokens={(tokens) => void patchAppSettings({ autoCompactTokens: tokens })}
                lastErrorDiagnosis={chat()?.lastErrorDiagnosis ?? null}
                onDismissErrorDiagnosis={() => {
                  const k = chatKey();
                  if (chats[k]) setChats(k, "lastErrorDiagnosis", null);
                }}
                onOpenSettings={() => openSettings()}
                onBack={() => setView("workspace")}
                onConnect={(alias) => void connect(alias)}
                onAccountLogin={(alias) => openAccountLogin(alias)}
                onAccountLogout={(alias) => logoutHostAccount(alias)}
                accountBusyHost={accountBusyHost()}
              />
            </Show>
              }
            >
              <PluginViewHost
                viewKey={activePluginViewKey()}
                onBack={() => setView("workspace")}
              />
            </Show>
          }
        >
          <div class="workspace-shell" inert={compactRailOpen()}>
            <header class="topbar" data-tauri-drag-region={macDragRegion()}>
              <div class="breadcrumbs">
                <button
                  ref={compactRailToggle}
                  type="button"
                  class="icon compact-rail-toggle"
                  classList={{ active: isCompactRail() ? compactRailOpen() : railOpen() }}
                  title={t.sidebar.toggleRail}
                  aria-label={t.sidebar.toggleRail}
                  aria-controls="workspace-rail"
                  aria-expanded={isCompactRail() ? compactRailOpen() : railOpen()}
                  onClick={toggleRail}
                >
                  <PanelLeft size={16} />
                </button>
                <EnvironmentSwitcherPill
                  remoteSession={remoteSession()}
                  remoteStatus={remoteStatus()}
                  switchingId={envSwitchingId()}
                  disconnectingClientId={disconnectingClientId()}
                  onSelectLocal={() => void switchToLocalEnvironment()}
                  onSelectProfile={(profile) => void switchToRemoteProfile(profile)}
                  onRefreshRemote={() => void refresh()}
                  onOpenManageRemote={openManageRemoteFromSwitcher}
                  onChangeStartupMode={(mode) => void updateRemoteStartupMode(mode)}
                  onDisconnectClient={(clientId) => void handleDisconnectRemoteClient(clientId)}
                />
                <Show when={current() && current()!.kind !== "local"}>
                  <span class="slash">/</span>
                  <span title={current()?.label}>{current()?.label}</span>
                </Show>
                <Show
                  when={selectedPath()}
                  fallback={
                    <Show when={Boolean(selectedCascade())}>
                      <span class="slash">/</span>
                      <strong>{projectSidebarTreeText.span8}</strong>
                    </Show>
                  }
                >
                  <span class="slash">/</span>
                  <strong title={activeWorkspacePaths().join("\n")}>
                    {activeWorkspaceDisplayName()}
                  </strong>
                  <Show when={activeWorkspace() && activeWorkspacePaths().length > 1}>
                    <button
                      type="button"
                      class="ws-multi-pill"
                      title={`点击管理工作区目录：\n${activeWorkspacePaths().join("\n")}`}
                      onClick={() => {
                        const ws = activeWorkspace();
                        if (ws) openManageWorkspaceModal(selectedHost(), ws, false);
                      }}
                    >
                      <Layers size={11} />
                      <span>{activeWorkspacePaths().length} 目录</span>
                    </button>
                  </Show>
                </Show>
              </div>
              <div class="mode-switcher" role="group" aria-label={t.topbar.modeSwitchLabel} data-tauri-drag-region="false">
                <button
                  type="button"
                  class="mode-btn"
                  classList={{ active: workspaceMode() === "agent" }}
                  aria-pressed={workspaceMode() === "agent"}
                  title={t.topbar.modeAgentTip}
                  onClick={() => switchWorkspaceMode("agent")}
                >
                  <Sparkles size={13} />
                  <span>{t.topbar.modeAgent}</span>
                </button>
                <button
                  type="button"
                  class="mode-btn"
                  classList={{ active: workspaceMode() === "ide" }}
                  aria-pressed={workspaceMode() === "ide"}
                  title={t.topbar.modeIdeTip}
                  onClick={() => switchWorkspaceMode("ide")}
                >
                  <Code2 size={13} />
                  <span>{t.topbar.modeIde}</span>
                </button>
              </div>
              <div class="topbar-actions">
                <button
                  type="button"
                  class="topbar-search-btn"
                  title={zh.globalSearchTitle(formatShortcutDisplay(shortcutCombo("globalSearch")))}
                  aria-label={zh.ariaLabel}
                  onClick={() => setGlobalSearchOpen(true)}
                >
                  <Search size={13} />
                  <span class="topbar-search-label">{zh.workbenchTabsLabel2}</span>
                  <kbd class="topbar-kbd">{formatShortcutDisplay(shortcutCombo("globalSearch"))}</kbd>
                </button>
                <Show
                  when={session().upgrading}
                  fallback={
                    <Show when={session().languageServerUpdate}>
                      {(version) => (
                        <button class="secondary compact" onClick={() => void upgradeLanguageServer(selectedHost())}>
                          {serverUpdate.upgrade(version())}
                        </button>
                      )}
                    </Show>
                  }
                >
                  <span role="status" class="connection">
                    {serverUpdate.updating}
                  </span>
                </Show>
                <Show when={current()}>
                  <div
                    class="connection"
                    title={
                      [
                        session().languageServerVersion
                          ? serverUpdate.installed(session().languageServerVersion!)
                          : "",
                        session().dataDirMode === "isolated"
                          ? zh.text3
                          : isSharedDataDirMode(session().dataDirMode)
                            ? zh.sharedDataDirTooltip(
                                session().appDataDir || dataDirNameForMode(session().dataDirMode!),
                              )
                            : "",
                      ]
                        .filter(Boolean)
                        .join(" / ") || undefined
                    }
                  >
                    <span class={"status-dot " + session().phase} />
                    <span>{t.phase[session().phase]}</span>
                    <Show when={session().phase === "online" && session().dataDirMode === "isolated"}>
                      <span class="mode-tag isolated">{zh.modeTag}</span>
                    </Show>
                    <Show when={session().phase !== "offline" && session().phase !== "connecting"}>
                      <button
                        class="icon"
                        title={t.topbar.disconnectHost}
                        aria-label={t.topbar.disconnectHost}
                        onClick={() => void disconnect(selectedHost())}
                      >
                        <Unplug size={14} />
                      </button>
                    </Show>
                  </div>
                </Show>
                <PriorityBell
                  items={priorityItems()}
                  onSelectItem={(item) => {
                    clearUnread(item.hostAlias, item.cascadeId);
                    focusConversationFromNotification(item.hostAlias, item.projectPath, item.cascadeId);
                  }}
                  onMarkAllRead={() => setUnreadMap({})}
                  onMarkItemRead={(item) => clearUnread(item.hostAlias, item.cascadeId)}
                />
                <ThemeToggle variant="icon" />
                <Show when={workspaceMode() === "agent"}>
                  <span class="topbar-divider" aria-hidden="true" />
                  <button
                    class="icon inspector-toggle"
                    classList={{ active: inspector() }}
                    title={inspector() ? ui("hideDetails") : ui("showDetails")}
                    aria-label={inspector() ? ui("hideDetails") : ui("showDetails")}
                    aria-expanded={inspector()}
                    onClick={() => {
                      const nextOpen = !inspector();
                      noteManualBrowserPanelChange(tab(), nextOpen);
                      panelAutoCollapsed = false;
                      setInspector(nextOpen);
                    }}
                  >
                    {inspector() ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
                  </button>
                </Show>
              </div>
            </header>
            <Show when={session().runtimeConflict}>
              {(conflict) => (
                <div class="runtime-conflict-banner" role="alert">
                  <AlertTriangle size={15} />
                  <span>{conflict().reason}</span>
                  <div class="runtime-conflict-actions">
                    <button
                      type="button"
                      class="secondary compact"
                      onClick={() => void disconnect(selectedHost())}
                    >
                      {zh.secondary}
                    </button>
                    <button
                      type="button"
                      class="icon"
                      title={zh.title2}
                      aria-label={zh.title2}
                      onClick={() => {
                        const host = selectedHost();
                        dismissedRuntimeConflict.set(host, epochs.get(host) ?? 0);
                        setSessions(hostKey(host), "runtimeConflict", null);
                      }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
              )}
            </Show>
            <div
              ref={workspaceRef}
              class="workspace"
              classList={{
                "mode-agent": workspaceMode() === "agent",
                "mode-ide": workspaceMode() === "ide",
                "inspector-hidden": !panelOpen(),
                "files-active": panelOpen() && tab() === "Files",
                "browser-active": panelOpen() && tab() === "Browser",
                "browser-expanded": panelOpen() && tab() === "Browser" && browserExpanded(),
              }}
              style={{
                "--inspector-width": `${tab() === "Browser" ? browserInspectorWidth() : inspectorWidth()}px`,
                "--ide-chat-width": `${ideChatWidth()}px`,
              }}
            >
              <main class="chat-pane">
                <div class="project-workspace">
                  <Show
                    when={current()}
                    fallback={
                      <div class="empty">
                        <div class="emblem">
                          <Terminal size={28} />
                        </div>
                        <h1>{t.empty.noHostTitle}</h1>
                        <p>{t.empty.noHostDescription}</p>
                        <div class="empty-actions">
                          <button type="button" class="primary" onClick={openAddSshModal}>
                            <Plus size={15} />
                            {t.empty.addSshHost}
                          </button>
                          <button type="button" class="secondary" onClick={() => openSettings()}>
                            <Settings size={15} />
                            {t.empty.openSettings}
                          </button>
                        </div>
                      </div>
                    }
                  >
                    <Show
                      when={session().phase === "online" && (selectedPath() || Boolean(selectedCascade()))}
                      fallback={
                        <Show
                          when={!(filesVisible() && canBrowse())}
                          fallback={
                            <div class="remote-chat-pending">
                              <Sparkles size={19} />
                              <p>{editorText.chatPending}</p>
                            </div>
                          }
                        >
                          <div
                            class="empty"
                            classList={{
                              "empty--wide": showLocalLsSetupCard() || Boolean(session().conflict),
                            }}
                          >
                            <Show
                              when={showLocalLsSetupCard()}
                              fallback={
                                <>
                                  <div class="emblem">
                                    <Show
                                      when={session().phase === "online"}
                                      fallback={<HostKindIcon kind={current()!.kind} size={28} />}
                                    >
                                      <Folder size={28} />
                                    </Show>
                                  </div>
                                  <div class="eyebrow">{t.empty.workspaceEyebrow(current()?.kind)}</div>
                                  <h1>
                                    {session().phase === "signIn" || session().phase === "authorizing"
                                      ? t.empty.signInTitle
                                      : session().phase === "online"
                                        ? t.empty.chooseProjectTitle
                                        : current()?.label}
                                  </h1>
                                  <p class="endpoint">{current() ? hostEndpointSummary(current()!) : ""}</p>
                                  <Show when={!session().conflict}>
                                    <SwitchPhase
                                      phase={session().phase}
                                      kind={current()?.kind}
                                      connect={() => connect(selectedHost())}
                                      add={() => showAdd(selectedHost())}
                                      newChat={() => startNewChat(selectedHost(), "")}
                                      canNewChat={canStartNewChat()}
                                      open={() => login("open_login")}
                                      submit={() => login("submit_login")}
                                      manageLs={() => openSettings(selectedHost())}
                                      callback={callback()}
                                      setCallback={setCallback}
                                    />
                                  </Show>
                                  <Show when={session().conflict}>
                                    {(conflict) => (
                                      <div class="empty-conflict-wrap">
                                        <OfficialConflictGuide
                                          conflict={conflict()}
                                          variant="card"
                                          stopping={stoppingConflictHost() === selectedHost()}
                                          onRetryShared={() => connect(selectedHost())}
                                          onStopOfficialAndConnect={() =>
                                            stopOfficialConflictAndConnect(selectedHost(), conflict())
                                          }
                                          onSwitchIsolatedPermanent={() =>
                                            setHostDataDirMode(selectedHost(), "isolated", true)
                                          }
                                          onConnectIsolatedOnce={() =>
                                            connect(selectedHost(), { isolated: true })
                                          }
                                        />
                                      </div>
                                    )}
                                  </Show>
                                  <Show when={session().error}>
                                    <div class="notice error">{session().error}</div>
                                  </Show>
                                </>
                              }
                            >
                              <div class="empty-setup-wrap">
                                <LocalLsSetupCard
                                  hostAlias={selectedHost()}
                                  hostLabel={current()!.label}
                                  status={localLsStatus()}
                                  loading={localLsProbing()}
                                  error={localLsProbeError()}
                                  onRefreshStatus={async () => {
                                    await probeLocalLsStatus(selectedHost());
                                  }}
                                  onReadyAndConnect={async () => {
                                    const alias = selectedHost();
                                    await probeLocalLsStatus(alias);
                                    await connect(alias);
                                  }}
                                  onOpenSettings={() => openSettings(selectedHost(), "clients")}
                                  runWithHostKeyRetry={runWithHostKeyRetry}
                                />
                              </div>
                            </Show>
                          </div>
                        </Show>
                      }
                    >
                      <div class="project-content">
                        <div class="project-chat">
                          <div class="chat-header">
                            <MessageSquare size={14} />
                            <h1 title={activeTitle()}>{activeTitle()}</h1>
                            <Show when={activeSwarmBadge()}>
                              {(sw) => (
                                <button
                                  type="button"
                                  class="chat-swarm-pill"
                                  classList={{
                                    "is-working": sw().state === "working",
                                    "is-standby": sw().state === "standby",
                                    "is-finished": sw().state === "finished",
                                  }}
                                  title={
                                    sw().title
                                      ? `${sw().title}（点击打开蜂群面板）`
                                      : "点击打开蜂群面板"
                                  }
                                  onClick={() => selectPanel("Swarm")}
                                >
                                  <span
                                    class="chat-swarm-pill-dot"
                                    classList={{
                                      "is-working": sw().state === "working",
                                      "is-standby": sw().state === "standby",
                                      "is-finished": sw().state === "finished",
                                    }}
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {sw().state === "working"
                                      ? sw().standbyCount > 0
                                        ? `蜂群工作中 (${sw().workingCount} 工作 / ${sw().standbyCount} 待机)`
                                        : `蜂群工作中 (${sw().workingCount})`
                                      : sw().state === "standby"
                                        ? `蜂群待机中 (${sw().standbyCount})`
                                        : `蜂群已结束 (${sw().totalWorkers})`}
                                  </span>
                                </button>
                              )}
                            </Show>
                            <BackgroundTasksPill
                              totalCount={activeBackgroundTasks().totalCount}
                              runningCount={activeBackgroundTasks().runningCount}
                              tooltip={formatRunningBackgroundTasksTooltip(
                                activeBackgroundTasks().runningTasks,
                              )}
                              onClick={() =>
                                openBackgroundTaskInTerminal(
                                  activeBackgroundTasks().primaryRunningTask?.taskId,
                                )
                              }
                            />
                            <div class="chat-header-actions">
                              <button type="button" class="icon" title={zh.readingBack} aria-label={zh.readingBack}
                                disabled={conversationNavigation().index <= 0} onClick={() => navigateConversation(-1)}>
                                <ArrowLeft size={13} />
                              </button>
                              <button type="button" class="icon" title={zh.readingForward} aria-label={zh.readingForward}
                                disabled={conversationNavigation().index >= conversationNavigation().locations.length - 1}
                                onClick={() => navigateConversation(1)}>
                                <ArrowRight size={13} />
                              </button>
                              <button
                                type="button"
                                class="icon"
                                classList={{ active: chatFindOpen() }}
                                title={zh.chatFindTitle(formatShortcutDisplay(shortcutCombo("chatFind")))}
                                aria-label={zh.ariaLabel2}
                                onClick={() => setChatFindOpen((prev) => !prev)}
                              >
                                <Search size={13} />
                              </button>
                              <button
                                class="icon"
                                title={t.sidebar.refreshHistory}
                                aria-label={t.sidebar.refreshHistory}
                                onClick={() => void loadHistory(selectedHost(), epochs.get(selectedHost()), true)}
                              >
                                <RefreshCw size={13} classList={{ spin: !!hostHistory(selectedHost()).loading }} />
                              </button>
                            </div>
                          </div>
                          <Show when={activePersistedCascade() && selectedPath() && !isConfiguredProject()}>
                            <div class="unmapped-banner">
                              <span>{t.chat.readOnlyHint}</span>
                              <button
                                class="secondary compact"
                                onClick={() => showAdd(selectedHost(), selectedPath())}
                              >
                                <FolderPlus size={14} />
                                {t.chat.addThisProject}
                              </button>
                            </div>
                          </Show>
                          <GoalAndStepsBar
                            goal={currentGoal()}
                            steps={chat()?.planSteps ?? []}
                            awaitingApproval={awaitingApproval()}
                            onUpdateGoal={(text) =>
                              updateCurrentGoal({
                                text,
                                completed: currentGoal()?.completed ?? false,
                                updatedAt: Date.now(),
                              })
                            }
                            onToggleGoalCompleted={(completed) => {
                              const g = currentGoal();
                              if (!g) return;
                              updateCurrentGoal({ ...g, completed, updatedAt: Date.now() });
                            }}
                            onClearGoal={() => updateCurrentGoal(null)}
                          />
                          <div class="conversation-stage">
                            <div class="chat-floating-pills" aria-live="polite">
                              <Show when={chatHydrating() && (chat()?.messages?.length ?? 0) > 0}>
                                <span class="chat-floating-pill" role="status" title="正在同步该会话的最新消息">
                                  <RefreshCw size={12} class="spin" />
                                  <span>同步中</span>
                                </span>
                              </Show>
                              <Show when={session().upgrading}>
                                <span class="chat-floating-pill" role="status">
                                  <span class="status-dot connecting" />
                                  <span>{serverUpdate.updating}</span>
                                </span>
                              </Show>
                              <Show
                                when={
                                  !session().upgrading &&
                                  (session().phase === "connecting" || session().phase === "starting")
                                }
                              >
                                <span class="chat-floating-pill" role="status">
                                  <span class={`status-dot ${session().phase}`} />
                                  <span>{t.phase[session().phase]}</span>
                                </span>
                              </Show>
                            </div>
                            <ChatFindBar
                              open={chatFindOpen()}
                              onClose={() => setChatFindOpen(false)}
                              targetContainer={() => (activeSubagent() ? subagentScrollEl() ?? messageListEl() : messageListEl())}
                              contentVersion={chatFindContentVersion()}
                              virtualMessages={chatFindVirtualMessages()}
                              onEnsureTurnMounted={(idx) => ensureVirtualTurnMounted(idx, "center")}
                              onActiveTurnChange={setActiveFindTurnIndex}
                              onJump={jumpToChatFindMatch}
                              enableShortcut={false}
                            />
                            <SubagentUnderlay covered={Boolean(activeSubagent())}>
                            <div class="conversation" ref={setMessageListEl}
                              onScroll={(event) => handleReadingScroll(event.currentTarget)}
                              onWheel={(event) => {
                                const el = event.currentTarget;
                                const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
                                const distToBottom = Math.max(0, maxScroll - el.scrollTop);
                                const shouldUnanchor = shouldUnanchorOnUserInput({
                                  kind: "wheel",
                                  deltaY: event.deltaY,
                                  maxScroll,
                                  distToBottom,
                                });
                                if (shouldUnanchor) {
                                  markUserScrollInput();
                                }
                                if (
                                  activeReadingKey === readingKey() &&
                                  !readingPaused() &&
                                  shouldUnanchor
                                ) {
                                  pauseReading(el);
                                }
                              }}
                              onTouchStart={markUserScrollInput}
                              onTouchMove={markUserScrollInput}
                              onPointerDown={(event) => {
                                const el = event.currentTarget;
                                pointerActiveInConversation = true;
                                const rect = el.getBoundingClientRect();
                                const scrollbarWidth = el.offsetWidth - el.clientWidth;
                                const onScrollbar =
                                  event.target === el &&
                                  (scrollbarWidth > 0
                                    ? event.clientX >= rect.left + el.clientWidth
                                    : event.clientX >= rect.right - 14);
                                if (onScrollbar) {
                                  markUserScrollInput();
                                  if (
                                    activeReadingKey === readingKey() &&
                                    !readingPaused() &&
                                    shouldUnanchorOnUserInput({
                                      kind: "scrollbar-drag",
                                      maxScroll: Math.max(0, el.scrollHeight - el.clientHeight),
                                    })
                                  ) {
                                    pauseReading(el);
                                  }
                                }
                              }}>
                              <div class="conversation-content" ref={setMessageContentEl}>
                              <Show
                                when={!chat()?.loading}
                                fallback={
                                  <div class="chat-empty">
                                    <div class="progress">
                                      <span class="status-dot connecting" /> {t.chat.loadingConversation}
                                    </div>
                                  </div>
                                }
                              >
                                <Show
                                  when={chat()?.messages.length || pendingUserEcho[chatKey()]}
                                  fallback={
                                    <div class="chat-empty">
                                      <OrbitMark />
                                      <h2>{t.chat.emptyTitle}</h2>
                                      <Show
                                        when={selectedPath()}
                                        fallback={<p>{t.chat.emptyNoProjectDescription}</p>}
                                      >
                                        <p>
                                          {t.chat.emptyDescriptionPrefix}
                                          <strong>
                                            {activeWorkspaceDisplayName()}
                                          </strong>
                                          {t.chat.emptyDescriptionSuffix}
                                        </p>
                                        <div class="prompts">
                                          <For each={t.chat.starterPromptCards}>
                                            {(card) => (
                                              <button
                                                type="button"
                                                class="prompt-card"
                                                onClick={() => {
                                                  const key = chatKey();
                                                  writeComposerDraft(key, updateDraftText(readComposerDraft(key), card.prompt, "replace"));
                                                  queueMicrotask(() => composerInputRef?.focus());
                                                }}
                                              >
                                                <span class="prompt-card-icon">
                                                  <StarterPromptIcon kind={card.icon} />
                                                </span>
                                                <span class="prompt-card-body">
                                                  <span class="prompt-card-title">{card.title}</span>
                                                  <span class="prompt-card-sub">{card.subtitle}</span>
                                                </span>
                                                <ArrowUpRight size={14} class="prompt-card-arrow" />
                                              </button>
                                            )}
                                          </For>
                                        </div>
                                      </Show>
                                    </div>
                                  }
                                >
                                  <Show when={(chat()?.messages.length ?? 0) > 0 ? chatKey() : undefined} keyed>
                                    <div
                                      class="conversation-virtual-list"
                                      ref={(el) => {
                                        setVirtualListEl(el);
                                        onCleanup(() => {
                                          if (untrack(virtualListEl) === el) setVirtualListEl(undefined);
                                        });
                                      }}
                                      style={{ height: `${virtualLayout().totalHeight}px` }}
                                    >
                                      <For each={visibleVirtualKeys()}>
                                        {(rowKey) => {
                                          const index = createMemo(() => {
                                            virtualLayout();
                                            return virtualFeed.getIndexByKey(rowKey);
                                          });
                                          const rowStart = createMemo(() => {
                                            virtualLayout();
                                            return virtualFeed.getOffsetByKey(rowKey)?.start ?? 0;
                                          });
                                          const currentMessage = createMemo(() => {
                                            const idx = index();
                                            return idx >= 0 ? chat()?.messages[idx] : undefined;
                                          });
                                          const readingId = () => {
                                            const idx = index();
                                            return idx >= 0 ? (readingIds()[idx] ?? rowKey) : rowKey;
                                          };
                                          const folds = messageFolds(() => rowKey, readingId);
                                          const isLastMessage = () => {
                                            const msg = currentMessage();
                                            return msg !== undefined && isLastChatMessage(msg);
                                          };
                                          const isStreamingThis = () => Boolean(isLastMessage() && chat()?.pending);
                                          const showLiveFeed = () =>
                                            isLastMessage() && (chat()?.liveActivities?.length ?? 0) > 0;
                                          return (
                                            <div
                                              class="conversation-virtual-row"
                                              style={{
                                                transform: `translate3d(0, ${rowStart()}px, 0)`,
                                              }}
                                            >
                                              <div
                                                class="conversation-virtual-item"
                                                data-turn-index={index()}
                                                data-msg-index={index()}
                                                data-reading-id={readingId()}
                                                ref={(el) => {
                                                  const motionEl = el as unknown as HeightMotionElementLike;
                                                  const initialIndex = untrack(index);
                                                  if (initialIndex >= 0) {
                                                    heightMotion.observeItem(initialIndex, rowKey, motionEl);
                                                  }
                                                  createEffect(() => {
                                                    const idx = index();
                                                    if (idx >= 0) {
                                                      heightMotion.observeItem(idx, rowKey, motionEl);
                                                    }
                                                  });
                                                  onCleanup(() => {
                                                    heightMotion.unobserveItem(rowKey);
                                                  });
                                                }}
                                              >
                                                <Show when={currentMessage()}>
                                                  {(message) => (
                                                    <Show
                                                      when={
                                                        message().text ||
                                                        message().cancelled ||
                                                        (message().segments?.length ?? 0) > 0 ||
                                                        (message().activities?.length ?? 0) > 0 ||
                                                        isStreamingThis() ||
                                                        showLiveFeed()
                                                      }
                                                    >
                                                      <Show
                                                        when={message().role !== "error"}
                                                        fallback={
                                                          <div class="notice error">
                                                            {message().text}
                                                          </div>
                                                        }
                                                      >
                                                        <Show
                                                          when={message().role === "assistant"}
                                                          fallback={
                                                            <article class="message you">
                                                              <div class="message-user-wrap">
                                                                <div class="message-body">
                                                                  <MarkdownMessage
                                                                    host={selectedHost()}
                                                                    project={selectedPath() || undefined}
                                                                    role="user"
                                                                    text={message().text}
                                                                    images={message().images}
                                                                    readingFolds={folds}
                                                                    slashCommands={activeSlashCommands()}
                                                                    showActions={Boolean(message().text || message().images?.length)}
                                                                    onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                                    onOpenFileAtLine={(info) => openFileAtLine(info)}
                                                                    onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                                                    onOpenCustomization={(id) => openCustomizationInSettings(id, selectedHost())}
                                                                    onOpenInBrowser={openUrlInBuiltInBrowser}
                                                                    onOpenLightbox={setLightboxItem}
                                                                    mermaidLabels={mermaidBlockText}
                                                                    onForkHere={
                                                                      activePersistedCascade() && !isResending(chatKey()) && !chat()?.pending
                                                                        ? () =>
                                                                            void forkConversation(
                                                                              selectedHost(),
                                                                              activePersistedCascade(),
                                                                              message().stepIndex,
                                                                            )
                                                                        : undefined
                                                                    }
                                                                    onEditResend={
                                                                      activePersistedCascade() && !isResending(chatKey()) && !chat()?.pending && ready() && message().stepIndex != null
                                                                        ? (payload) =>
                                                                            void editAndResendMessage(
                                                                              index(),
                                                                              message().stepIndex,
                                                                              payload,
                                                                            )
                                                                        : undefined
                                                                    }
                                                                    editComposerContext={{
                                                                      slashCommands: activeSlashCommands(),
                                                                      fileCandidates,
                                                                      mentionScope: canBrowse() ? activeFileCandidateScope() : undefined,
                                                                      mentionConversationKey: chatKey(),
                                                                      mentionConversations: activeMentionConversations(),
                                                                      longPasteThreshold: settings().pasteCollapseThreshold ?? 600,
                                                                      onOpenFileCitation: (citation, isCurrent) => void openComposerFileCitation(citation, isCurrent),
                                                                    }}
                                                                    onQuote={(txt) => quoteTextToComposer(txt)}
                                                                    onAskBtw={(txt) => openBtwCard(txt)}
                                                                  />
                                                                </div>
                                                              </div>
                                                            </article>
                                                          }
                                                        >
                                                          <Show when={true}>
                                                            {(() => {
                                                              const hasSegments = () => (message().segments?.length ?? 0) > 0;
                                                              const showPlainLiveFeed = () =>
                                                                showLiveFeed() &&
                                                                !hasSegments() &&
                                                                (!message().text?.trim() ||
                                                                  hasConcreteLiveActivity(chat()?.liveActivities) ||
                                                                  (isStreamingThis() &&
                                                                    hasRunningThinkingOrFocus(chat()?.liveActivities)));
                                                              const copyBody = () => extractNextButtons(message().text).body;
                                                              const canShowTurnFooter = () => !isStreamingThis() && Boolean(message().text);
                                                              const canForkTurn = () =>
                                                                Boolean(activePersistedCascade() && !isResending(chatKey()) && !chat()?.pending);
                                                              const forkTurn = () =>
                                                                void forkConversation(
                                                                  selectedHost(),
                                                                  activePersistedCascade(),
                                                                  message().stepIndex,
                                                                );
                                                              const turnTokensText = () => {
                                                                if (!isLastMessage()) return null;
                                                                const ctx = chat()?.telemetry?.contextTokens;
                                                                if (typeof ctx !== "number" || ctx <= 0) return null;
                                                                const compact = formatCompactTokenCount(ctx);
                                                                return compact ? assistantTimelineText.turnFooterTokens(compact) : null;
                                                              };
                                                              const turnDurationMs = () =>
                                                                isLastMessage() && !isStreamingThis() ? chat()?.lastTurnDurationMs ?? null : null;
                                                              const turnDurationText = () => {
                                                                const ms = turnDurationMs();
                                                                return ms != null && ms > 0 ? formatTurnDuration(ms) : null;
                                                              };
                                                              const turnFooterEl = createMemo(() =>
                                                                canShowTurnFooter() ? (
                                                                  <AssistantTurnFooter
                                                                    copyText={copyBody()}
                                                                    isLast={isLastMessage()}
                                                                    onQuote={copyBody() ? () => quoteTextToComposer(copyBody()) : undefined}
                                                                    onAskBtw={copyBody() ? () => openBtwCard(copyBody()) : undefined}
                                                                    onForkHere={canForkTurn() ? forkTurn : undefined}
                                                                    tokensText={turnTokensText()}
                                                                    durationText={turnDurationText()}
                                                                    modelLabel={isLastMessage() ? activeModelDisplayLabel() : null}
                                                                  />
                                                                ) : undefined,
                                                              );

                                                              return (
                                                                <article
                                                                  class="message assistant"
                                                                  classList={{ "has-turn-footer": canShowTurnFooter() }}
                                                                >
                                                                  <div class="avatar assistant">
                                                                    <OrbitMark />
                                                                  </div>
                                                                  <div class="message-body">
                                                                    <div class="message-head">
                                                                      <strong>{t.chat.roleAssistant}</strong>
                                                                      <Show when={message().cancelled}>
                                                                        <span class="cancelled-badge">{reviewText.chat.cancelled}</span>
                                                                      </Show>
                                                                      <Show when={message().text && !canShowTurnFooter()}>
                                                                        <div class="message-head-actions">
                                                                          <MessageCopyButton text={copyBody()} />
                                                                        </div>
                                                                      </Show>
                                                                    </div>
                                                                    <Show
                                                                      when={hasSegments()}
                                                                      fallback={
                                                                        <>
                                                                          <Show when={showPlainLiveFeed()}>
                                                                            <LiveActivityFeed
                                                                              items={chat()?.liveActivities ?? []}
                                                                              streaming={isStreamingThis()}
                                                                              onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                                            />
                                                                          </Show>
                                                                          <Show
                                                                            when={
                                                                              !showPlainLiveFeed() &&
                                                                              message().activities &&
                                                                              message().activities!.length > 0
                                                                            }
                                                                          >
                                                                            <AssistantActivityTrace
                                                                              folds={folds}
                                                                              activities={message().activities!}
                                                                              toolCount={message().toolCount ?? 0}
                                                                            />
                                                                          </Show>
                                                                          <Show
                                                                            when={message().text}
                                                                            fallback={
                                                                              <Show
                                                                                when={
                                                                                  !message().cancelled &&
                                                                                  !showPlainLiveFeed() &&
                                                                                  !(message().activities?.length ?? 0)
                                                                                }
                                                                              >
                                                                                <ThinkingDots label={t.chat.thinking} />
                                                                              </Show>
                                                                            }
                                                                          >
                                                                            <MarkdownMessage
                                                                              readingFolds={folds}
                                                                              host={selectedHost()}
                                                                              project={selectedPath() || undefined}
                                                                              role="assistant"
                                                                              text={message().text}
                                                                              streaming={isStreamingThis()}
                                                                              showSuggestions={false}
                                                                              showActions={false}
                                                                              onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                                              onOpenFileAtLine={(info) => openFileAtLine(info)}
                                                                              onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                                                              onOpenSwarm={() => selectPanel("Swarm")}
                                                                              onOpenConversation={(cid) => openSubagentConversation(cid)}
                                                                              onOpenCustomization={(id) => openCustomizationInSettings(id, selectedHost())}
                                                                              onOpenInBrowser={openUrlInBuiltInBrowser}
                                                                              onOpenLightbox={setLightboxItem}
                                                                              mermaidLabels={mermaidBlockText}
                                                                              onForkHere={!canShowTurnFooter() && canForkTurn() ? forkTurn : undefined}
                                                                              onQuote={canShowTurnFooter() ? undefined : (txt) => quoteTextToComposer(txt)}
                                                                              onAskBtw={canShowTurnFooter() ? undefined : (txt) => openBtwCard(txt)}
                                                                            />
                                                                          </Show>
                                                                          {turnFooterEl()}
                                                                        </>
                                                                      }
                                                                    >
                                                                      <AssistantTimeline
                                                                        readingFolds={folds}
                                                                        host={selectedHost()}
                                                                        project={selectedPath() || undefined}
                                                                        segments={message().segments!}
                                                                        streaming={isStreamingThis()}
                                                                        liveActivities={isStreamingThis() ? (chat()?.liveActivities ?? []) : undefined}
                                                                        startedAtMs={isStreamingThis() ? (chat()?.turnStartedAtMs ?? null) : null}
                                                                        durationMs={turnDurationMs()}
                                                                        turnLabels={ASSISTANT_TURN_LABELS}
                                                                        openSubagentLabel={assistantTimelineText.openSubagent}
                                                                        onOpenSubagent={(info) => openSubagentFromInfo(info)}
                                                                        onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                                        onOpenFileAtLine={(info) => openFileAtLine(info)}
                                                                        onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                                                        onOpenSwarm={() => selectPanel("Swarm")}
                                                                        onOpenConversation={(cid) => openSubagentConversation(cid)}
                                                                        onOpenCustomization={(id) => openCustomizationInSettings(id, selectedHost())}
                                                                        onOpenInBrowser={openUrlInBuiltInBrowser}
                                                                        onOpenLightbox={setLightboxItem}
                                                                        mermaidLabels={mermaidBlockText}
                                                                        onForkHere={canForkTurn() ? forkTurn : undefined}
                                                                        onQuote={(txt) => quoteTextToComposer(txt)}
                                                                        onAskBtw={(txt) => openBtwCard(txt)}
                                                                        turnFooter={turnFooterEl()}
                                                                      />
                                                                    </Show>
                                                                  </div>
                                                                </article>
                                                              );
                                                            })()}
                                                          </Show>
                                                        </Show>
                                                      </Show>
                                                    </Show>
                                                  )}
                                                </Show>
                                              </div>
                                            </div>
                                          );
                                        }}
                                      </For>
                                    </div>
                                  </Show>
                                  <Show when={pendingUserEcho[chatKey()]}>
                                    {(echo) => (
                                      <>
                                        <article class="message you" data-reading-id="pending-prompt">
                                          <div class="message-user-wrap">
                                            <div class="message-body">
                                              <MarkdownMessage
                                                host={selectedHost()}
                                                project={selectedPath() || undefined}
                                                role="user"
                                                text={echo().text}
                                                images={echo().images}
                                                slashCommands={activeSlashCommands()}
                                                showSuggestions={false}
                                                showActions={false}
                                                onOpenCustomization={(id) => openCustomizationInSettings(id, selectedHost())}
                                                onOpenInBrowser={openUrlInBuiltInBrowser}
                                                onOpenLightbox={setLightboxItem}
                                                mermaidLabels={mermaidBlockText}
                                              />
                                            </div>
                                          </div>
                                        </article>
                                        <article class="message assistant">
                                          <div class="avatar assistant">
                                            <OrbitMark />
                                          </div>
                                          <div class="message-body">
                                            <div class="message-head">
                                              <strong>{t.chat.roleAssistant}</strong>
                                            </div>
                                            <ThinkingDots label={t.chat.thinking} />
                                          </div>
                                        </article>
                                      </>
                                    )}
                                  </Show>
                                </Show>
                              </Show>
                              <For each={chat()?.approvals?.map(approvalKey)}>
                                {(key) => (
                                  <Show when={chat()?.approvals?.find((item) => approvalKey(item) === key)}>
                                    {(approval) => (
                                      <ApprovalCard
                                        approval={approval()}
                                        host={selectedHost()}
                                        project={selectedPath()}
                                        cascadeId={activePersistedCascade() || undefined}
                                        effectiveApprovalPolicy={activeConversationApproval().effectivePolicy}
                                        browserSessionAutoAllow={isBrowserSessionAutoAllowed(
                                          selectedHost(),
                                          activePersistedCascade() || selectedCascade(),
                                        )}
                                        onEnableBrowserSessionAutoAllow={() => {
                                          const cid = activePersistedCascade() || selectedCascade();
                                          if (cid) {
                                            enableBrowserSessionAutoAllow(
                                              selectedHost(),
                                              selectedPath(),
                                              cid,
                                            );
                                          }
                                        }}
                                      />
                                    )}
                                  </Show>
                                )}
                              </For>
                              <Show when={chat()?.lastErrorDiagnosis}>
                                {(diag) => (
                                  <div class="chat-diagnosis-banner" role="alert">
                                    <div class="chat-diagnosis-head">
                                      <AlertTriangle size={14} />
                                      <strong>{diag().title}</strong>
                                      <span class="chat-diagnosis-badge">{diag().category}</span>
                                      <button
                                        type="button"
                                        class="icon chat-diagnosis-close"
                                        title={zh.title4}
                                        aria-label={zh.title4}
                                        onClick={() => setChats(chatKey(), "lastErrorDiagnosis", null)}
                                      >
                                        <X size={13} />
                                      </button>
                                    </div>
                                    <p class="chat-diagnosis-suggestion">{diag().suggestion}</p>
                                    <div class="chat-diagnosis-actions">
                                      <button
                                        type="button"
                                        class="secondary compact"
                                        onClick={() => selectPanel("Usage")}
                                      >
                                        {zh.secondary6}
                                      </button>
                                      <button
                                        type="button"
                                        class="secondary compact"
                                        onClick={() => openSettings("", "diagnostics")}
                                      >
                                        {zh.secondary7}
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </Show>
                              <Show when={(chat()?.error && !chat()?.lastErrorDiagnosis) || session().error}>
                                <div class="notice error">{chat()?.error ?? session().error}</div>
                              </Show>
                              <Show
                                when={
                                  reconnectingCascade() &&
                                  reconnectingCascade() === activePersistedCascade()
                                }
                              >
                                <div class="chat-bg-wakeup-bar" role="status">
                                  <RefreshCw size={13} class="spin" />
                                  <span>{zh.span}</span>
                                </div>
                              </Show>
                              <SelectionQuoteBar
                                container={messageListEl}
                                onQuote={(selectedText) => quoteTextToComposer(selectedText, true)}
                                onAskBtw={(selectedText) => openBtwCard(selectedText)}
                              />
                              <Show when={activeBtwThreads().length > 0}>
                                <div class="chat-btw-wrap">
                                  <BtwSideChat
                                    host={selectedHost()}
                                    threads={activeBtwThreads()}
                                    onAsk={(question, threadId) => void askBtwQuestion(question, threadId)}
                                    onStop={(threadId) => void stopBtwThread(threadId)}
                                    onSendSummaryToMain={(summaryMd) => {
                                      const key = chatKey();
                                      const draft = readComposerDraft(key);
                                      const existing = draft.rawText;
                                      const joined = existing.trim()
                                        ? `${existing.trimEnd()}\n\n${summaryMd}`
                                        : summaryMd;
                                      writeComposerDraft(key, updateDraftText(draft, joined, "append"));
                                      queueMicrotask(() => composerInputRef?.focus());
                                      showToast(zh.text5, "success");
                                    }}
                                    onDeleteThread={(threadId) => deleteBtwThread(threadId)}
                                    onDeleteTurn={(turnId, threadId) => deleteBtwTurn(turnId, threadId)}
                                    onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                    onOpenFileAtLine={(info) => openFileAtLine(info)}
                                    onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                    onOpenCustomization={(id) => openCustomizationInSettings(id, selectedHost())}
                                    onOpenLightbox={setLightboxItem}
                                  />
                                </div>
                              </Show>
                              </div>
                            </div>
                            <Show when={readingPaused() && readingDistToBottom() > 24}>
                              <button type="button" class="secondary compact conversation-bottom"
                                onClick={resumeReadingBottom}>
                                <ArrowDown size={13} />
                                {newReadingActivity() ? zh.readingNewBottom : zh.readingBottom}
                              </button>
                            </Show>
                            <ChatMinimap
                              items={minimapItems()}
                              modelEntries={minimapModelEntries()}
                              getActiveIndex={(st, vh) => {
                                const el = messageListEl();
                                const listTop = el ? getVirtualListOffsetTop(el) : 0;
                                return findActiveMinimapIndex({
                                  offsets: minimapActiveOffsets(),
                                  totalHeight: virtualLayout().totalHeight,
                                  scrollTop: Math.max(0, st - listTop),
                                  viewportHeight: vh,
                                });
                              }}
                              scrollContainer={messageListEl}
                              onJump={jumpToMessage}
                            />
                            </SubagentUnderlay>
                            <SubagentLayer
                              subagent={activeSubagent()}
                              onClose={closeSubagentLayer}
                              onSelectSubagent={(next) => {
                                if (next.cascadeId) {
                                  openSubagentConversation(next.cascadeId, next.title);
                                } else {
                                  void loadSubagentData(next);
                                }
                              }}
                              labels={subagentLayerText}
                              loading={Boolean(activeSubagent()?.loading)}
                              error={activeSubagent()?.error ?? null}
                              empty={Boolean(
                                activeSubagent() &&
                                  !activeSubagent()!.loading &&
                                  !activeSubagent()!.error &&
                                  activeSubagent()!.messages.length === 0 &&
                                  activeSubagent()!.transcriptEntries.length === 0 &&
                                  !activeSubagent()!.fallbackDetail?.trim(),
                              )}
                              onRetry={retryActiveSubagent}
                              scrollRef={(el) => setSubagentScrollEl(el)}
                              headerActions={
                                <Show when={activeSubagent()?.cascadeId}>
                                  {(cid) => (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      class="ag-subagent-open-btn"
                                      title={subagentLayerText.openFullConversationTitle}
                                      onClick={() => {
                                        const cur = activeSubagent();
                                        const host = cur?.host || selectedHost();
                                        closeSubagentLayer();
                                        void openOrphanConversation(host, cid());
                                      }}
                                    >
                                      <ExternalLink size={ICON_SIZE.xs} aria-hidden="true" />
                                      <span>{subagentLayerText.openFullConversation}</span>
                                    </Button>
                                  )}
                                </Show>
                              }
                            >
                              {(item) => (
                                <div class="ag-subagent-messages">
                                  <Show
                                    when={item().messages.length > 0}
                                    fallback={
                                      <Show
                                        when={item().transcriptEntries.length > 0}
                                        fallback={
                                          <Show when={item().fallbackDetail?.trim()}>
                                            {(detail) => (
                                              <div class="ag-subagent-detail-card">
                                                <div class="ag-subagent-detail-label">
                                                  {subagentLayerText.detailOnlyLabel}
                                                </div>
                                                <MarkdownMessage
                                                  host={item().host || selectedHost()}
                                                  project={item().project || selectedPath() || undefined}
                                                  role="assistant"
                                                  text={detail()}
                                                  showSuggestions={false}
                                                  showActions={false}
                                                  onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                  onOpenFileAtLine={(info) => openFileAtLine(info)}
                                                  onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                                  onOpenSwarm={() => selectPanel("Swarm")}
                                                  onOpenConversation={(cid) => openSubagentConversation(cid)}
                                                  onOpenCustomization={(id) => openCustomizationInSettings(id, item().host || selectedHost())}
                                                  onOpenInBrowser={openUrlInBuiltInBrowser}
                                                  onOpenLightbox={setLightboxItem}
                                                  mermaidLabels={mermaidBlockText}
                                                />
                                              </div>
                                            )}
                                          </Show>
                                        }
                                      >
                                        <For each={item().transcriptEntries}>
                                          {(entry) => (
                                            <div
                                              class="ag-subagent-entry"
                                              classList={{
                                                "is-user": entry.role === "user",
                                                "is-error": entry.role === "error",
                                              }}
                                            >
                                              <span class="ag-subagent-entry-role">
                                                {entry.role === "user"
                                                  ? subagentLayerText.roleUser
                                                  : entry.role === "error"
                                                    ? subagentLayerText.roleError
                                                    : subagentLayerText.roleAgent}
                                              </span>
                                              <MarkdownMessage
                                                host={item().host || selectedHost()}
                                                project={item().project || selectedPath() || undefined}
                                                role={entry.role === "user" ? "user" : "assistant"}
                                                text={entry.text}
                                                showSuggestions={false}
                                                showActions={false}
                                                onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                onOpenFileAtLine={(info) => openFileAtLine(info)}
                                                onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                                onOpenSwarm={() => selectPanel("Swarm")}
                                                onOpenConversation={(cid) => openSubagentConversation(cid)}
                                                onOpenCustomization={(id) => openCustomizationInSettings(id, item().host || selectedHost())}
                                                onOpenInBrowser={openUrlInBuiltInBrowser}
                                                onOpenLightbox={setLightboxItem}
                                                mermaidLabels={mermaidBlockText}
                                              />
                                            </div>
                                          )}
                                        </For>
                                      </Show>
                                    }
                                  >
                                    <For each={item().messages}>
                                      {(subMsg) => (
                                        <Show
                                          when={subMsg.role !== "error"}
                                          fallback={<div class="notice error">{subMsg.text}</div>}
                                        >
                                          <Show
                                            when={subMsg.role === "assistant"}
                                            fallback={
                                              <article class="message you">
                                                <div class="message-user-wrap">
                                                  <div class="message-body">
                                                    <MarkdownMessage
                                                      host={item().host || selectedHost()}
                                                      project={item().project || selectedPath() || undefined}
                                                      role="user"
                                                      text={subMsg.text}
                                                      images={subMsg.images}
                                                      showSuggestions={false}
                                                      showActions={false}
                                                      onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                      onOpenFileAtLine={(info) => openFileAtLine(info)}
                                                      onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                                      onOpenCustomization={(id) => openCustomizationInSettings(id, item().host || selectedHost())}
                                                      onOpenInBrowser={openUrlInBuiltInBrowser}
                                                      onOpenLightbox={setLightboxItem}
                                                      mermaidLabels={mermaidBlockText}
                                                    />
                                                  </div>
                                                </div>
                                              </article>
                                            }
                                          >
                                            <article class="message assistant">
                                              <div class="avatar assistant">
                                                <OrbitMark />
                                              </div>
                                              <div class="message-body">
                                                <div class="message-head">
                                                  <strong>{item().title || t.chat.roleAssistant}</strong>
                                                  <Show when={subMsg.cancelled}>
                                                    <span class="cancelled-badge">{reviewText.chat.cancelled}</span>
                                                  </Show>
                                                </div>
                                                <Show
                                                  when={(subMsg.segments?.length ?? 0) > 0}
                                                  fallback={
                                                    <Show when={subMsg.text}>
                                                      <MarkdownMessage
                                                        host={item().host || selectedHost()}
                                                        project={item().project || selectedPath() || undefined}
                                                        role="assistant"
                                                        text={subMsg.text}
                                                        showSuggestions={false}
                                                        showActions={false}
                                                        onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                        onOpenFileAtLine={(info) => openFileAtLine(info)}
                                                        onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                                        onOpenSwarm={() => selectPanel("Swarm")}
                                                        onOpenConversation={(cid) => openSubagentConversation(cid)}
                                                        onOpenCustomization={(id) => openCustomizationInSettings(id, item().host || selectedHost())}
                                                        onOpenInBrowser={openUrlInBuiltInBrowser}
                                                        onOpenLightbox={setLightboxItem}
                                                        mermaidLabels={mermaidBlockText}
                                                      />
                                                    </Show>
                                                  }
                                                >
                                                  <AssistantTimeline
                                                    host={item().host || selectedHost()}
                                                    project={item().project || selectedPath() || undefined}
                                                    segments={subMsg.segments!}
                                                    turnLabels={ASSISTANT_TURN_LABELS}
                                                    openSubagentLabel={assistantTimelineText.openSubagent}
                                                    onOpenSubagent={(info) => openSubagentFromInfo(info)}
                                                    onOpenFile={(filePath) => openFileAtLine({ path: filePath })}
                                                    onOpenFileAtLine={(info) => openFileAtLine(info)}
                                                    onFileLinkContextMenu={(info, ev) => openFileLinkMenu(info, ev)}
                                                    onOpenSwarm={() => selectPanel("Swarm")}
                                                    onOpenConversation={(cid) => openSubagentConversation(cid)}
                                                    onOpenCustomization={(id) => openCustomizationInSettings(id, item().host || selectedHost())}
                                                    onOpenInBrowser={openUrlInBuiltInBrowser}
                                                    onOpenLightbox={setLightboxItem}
                                                    mermaidLabels={mermaidBlockText}
                                                  />
                                                </Show>
                                              </div>
                                            </article>
                                          </Show>
                                        </Show>
                                      )}
                                    </For>
                                  </Show>
                                </div>
                              )}
                            </SubagentLayer>
                          </div>
                          <div class="compose-wrap">
                            <SlotHost slotId="composer.status" />
                            <ChatComposer
                              value={drafts[chatKey()] ?? ""}
                              ordered={orderedDrafts[chatKey()]}
                              onOrderedChange={(next) => setOrderedDrafts(chatKey(), next)}
                              onInput={(val) => setDrafts(chatKey(), val)}
                              onSend={() => void send()}
                              onSendPayload={(payload) => void handleComposerPayload(payload)}
                              failedDrafts={failedComposerDrafts[chatKey()] ?? []}
                              onRestoreFailedDraft={restoreFailedComposerDraft}
                              onDismissFailedDraft={dismissFailedComposerDraft}
                              onStop={() => void stopChat()}
                              disabled={!canChat()}
                              canSend={
                                ready() &&
                                (Boolean(drafts[chatKey()]?.trim()) ||
                                  (composerImages[chatKey()]?.length ?? 0) > 0 ||
                                  (composerQuotes[chatKey()]?.length ?? 0) > 0 ||
                                  (composerPastes[chatKey()]?.length ?? 0) > 0)
                              }
                              pending={!!chat()?.pending}
                              submissionBlocked={isResending(chatKey())}
                              awaitingApproval={awaitingApproval()}
                              stopping={!!chat()?.stopping}
                              models={session().models ?? []}
                              selectedModel={session().model ?? ""}
                              onSelectModel={(id) => setSessions(hostKey(selectedHost()), "model", id)}
                              selectedEffort={selectedEffort()}
                              onSelectEffort={setSelectedEffort}
                              approvalPolicyOverride={activeConversationApproval().overridePolicy}
                              effectiveApprovalPolicy={activeConversationApproval().effectivePolicy}
                              globalApprovalPolicy={globalApprovalPolicy()}
                              onSelectApprovalPolicy={setActiveConversationApprovalPolicy}
                              images={composerImages[chatKey()] ?? []}
                              onImagesChange={(next) => setComposerImages(chatKey(), next)}
                              onOpenLightbox={setLightboxItem}
                              quotes={composerQuotes[chatKey()] ?? []}
                              onQuotesChange={(next) => setComposerQuotes(chatKey(), next)}
                              pastedBlocks={composerPastes[chatKey()] ?? []}
                              onPastedBlocksChange={(next) => setComposerPastes(chatKey(), next)}
                              longPasteThreshold={settings().pasteCollapseThreshold ?? 600}
                              sendShortcut={settings().sendShortcut === "ctrl_enter" ? "ctrl_enter" : "enter"}
                              nativeDropPoint={nativeDropPoint()}
                              nativeDropRef={(handle) => { nativeComposerDrop = handle; }}
                              fileCandidates={fileCandidates}
                              mentionScope={canBrowse() ? activeFileCandidateScope() : undefined}
                              mentionConversationKey={chatKey()}
                              sentPrompts={sentComposerPrompts()}
                              mentionConversations={activeMentionConversations()}
                              onOpenFileCitation={(citation, isCurrent) => void openComposerFileCitation(citation, isCurrent)}
                              onOpenBtw={() => openBtwCard()}
                              btwActiveCount={activeBtwThreads().length}
                              slashCommands={activeSlashCommands()}
                              queuedMessages={queues[chatKey()] ?? []}
                              onEnqueueMessage={(item) =>
                                setQueues(chatKey(), (prev) => [...(prev ?? []), item])
                              }
                              onReorderQueue={(next) => setQueues(chatKey(), next)}
                              onBeginQueueEdit={beginQueueEdit}
                              onRemoveQueuedMessage={(id) =>
                                setQueues(chatKey(), (prev) => (prev ?? []).filter((item) => item.id !== id))
                              }
                              canSendQueuedNow={canSendQueuedMessageNow(chatKey(), selectedCascade())}
                              onSendQueuedNow={(id) =>
                                void sendQueuedMessageNow(
                                  chatKey(),
                                  selectedHost(),
                                  selectedPath(),
                                  selectedCascade(),
                                  id,
                                )
                              }
                              onClearQueue={() => setQueues(chatKey(), [])}
                              gitStatus={composerGitStatus()}
                              onOpenGitDiff={() => openGitPanel("repo", true)}
                              quotaStatus={composerQuotaStatus()}
                              onOpenQuota={() => selectPanel("Usage")}
                              contextStatus={composerContextStatus()}
                              cacheStatus={composerCacheStatus()}
                              lsMemoryStatus={composerLsMemoryStatus()}
                              onOpenDiagnostics={() => openSettings("", "diagnostics")}
                              stallHint={activeStallHint()}
                              onCopyStallDiagnostics={(text) => {
                                void copyText(text).then((ok) => {
                                  if (ok) showToast(zh.text6, "success");
                                });
                              }}
                              replySuggestions={activeReplySuggestions()}
                              onSelectReplySuggestion={(suggestion) => {
                                const key = chatKey();
                                const draft = readComposerDraft(key);
                                if (draftContainsSuggestion(draft.rawText, suggestion)) {
                                  const ranges = findReplySuggestionRemovalRanges(draft.rawText, suggestion);
                                  if (ranges.length > 0) {
                                    writeComposerDraft(key, removeDraftRanges(draft, ranges));
                                  }
                                } else {
                                  const { nextDraft, added } = appendReplySuggestion(draft.rawText, suggestion);
                                  if (added) {
                                    writeComposerDraft(key, updateDraftText(draft, nextDraft, "append"));
                                  }
                                }
                                queueMicrotask(() => composerInputRef?.focus());
                              }}
                              placeholder={selectedPath() ? t.chat.inputPlaceholder : t.chat.inputPlaceholderNoProject}
                              inputAriaLabel={t.chat.inputAriaLabel}
                              modelAriaLabel={t.chat.modelAriaLabel}
                              loadingModelsLabel={t.chat.loadingModels}
                              sendLabel={t.chat.sendMessage}
                              stopLabel={reviewText.chat.stop}
                              stoppingLabel={reviewText.chat.stopping}
                              connectionModeLabel={t.chat.connectionMode(current()?.kind)}
                              hostLabel={current()?.label}
                              enterHintLabel={
                                settings().sendShortcut === "ctrl_enter"
                                  ? zh.composeWrap
                                  : t.chat.enterToSend
                              }
                              resumedBadge={activePersistedCascade() ? t.chat.resumedBadge : undefined}
                              inputRef={(el) => {
                                composerInputRef = el;
                              }}
                            />
                          </div>
                        </div>
                      </div>
                    </Show>
                  </Show>
                </div>
              </main>
              <div class="workspace-handle">
                <ResizeHandle
                  direction="horizontal"
                  hidden={!panelOpen()}
                  onResize={resizeWorkspaceSplit}
                  onReset={resetWorkspaceSplit}
                  onDragStart={() => {
                    splitDragMode = workspaceMode();
                    splitDragStart =
                      splitDragMode === "ide"
                        ? ideChatWidth()
                        : tab() === "Browser"
                          ? browserInspectorWidth()
                          : inspectorWidth();
                    splitDragDraft = splitDragStart;
                  }}
                  onDragMove={({ totalDelta }) => {
                    const bounds = resolveInspectorWidthBounds({
                      mode: splitDragMode,
                      activeTab: tab(),
                      workspaceWidth: workspaceRef?.clientWidth,
                      expanded: browserExpanded(),
                    });
                    splitDragDraft = clampNumber(splitDragStart - totalDelta, bounds.min, bounds.max);
                    workspaceRef?.style.setProperty(bounds.cssVarName, `${splitDragDraft}px`);
                  }}
                  onDragEnd={() => {
                    if (splitDragDraft <= 0) return;
                    if (splitDragMode === "ide") {
                      if (splitDragDraft !== ideChatWidth()) {
                        setIdeChatWidth(splitDragDraft);
                        writeStorage(STORAGE_IDE_CHAT_WIDTH, String(splitDragDraft));
                      }
                    } else if (tab() === "Browser") {
                      if (splitDragDraft !== browserInspectorWidth()) {
                        setBrowserInspectorWidth(splitDragDraft);
                        writeStorage(STORAGE_BROWSER_INSPECTOR_WIDTH, String(splitDragDraft));
                      }
                    } else {
                      if (splitDragDraft !== inspectorWidth()) {
                        setInspectorWidth(splitDragDraft);
                        writeStorage(STORAGE_INSPECTOR_WIDTH, String(splitDragDraft));
                      }
                    }
                  }}
                  ariaLabel={t.sidebar.resizeSplit}
                />
              </div>
              <aside
                class="inspector"
                classList={{ "is-collapsed": !panelOpen() }}
                aria-hidden={!panelOpen() || undefined}
                inert={!panelOpen()}
                aria-label={ui("panel")}
              >
                <div class="inspector-inner">
                <Show when={workspaceMode() === "agent"}>
                  <button
                    type="button"
                    class="panel-back-chat"
                    onClick={() => {
                      noteManualBrowserPanelChange(tab(), false);
                      setInspector(false);
                    }}
                  >
                    <ChevronLeft size={14} />
                    <span>
                      {awaitingApproval()
                        ? ui("backToChatPending", { count: chat()?.approvals?.length ?? 0 })
                        : ui("backToChat")}
                    </span>
                  </button>
                </Show>
                <nav class="panel-tabs" aria-label={ui("workspaceViews")}>
                  <For each={WORKBENCH_TABS}>
                    {(item) => (
                      <button
                        type="button"
                        classList={{ selected: tab() === item.name }}
                        aria-current={tab() === item.name ? "page" : undefined}
                        title={item.label}
                        aria-label={item.label}
                        onClick={() => (item.name === "Git" ? openGitPanel() : selectPanel(item.name))}
                      >
                        <item.icon size={ICON_SIZE.sm} />
                        <span class="panel-tab-label">{item.label}</span>
                        <Show when={item.name === "Browser" && browserBadge().aiControlling}>
                          <span class="count count-live">
                            <span class="count-pulse" aria-hidden="true" />
                            AI
                          </span>
                        </Show>
                        <Show
                          when={
                            item.name === "Browser" &&
                            !browserBadge().aiControlling &&
                            browserBadge().unreadErrors > 0
                          }
                        >
                          <span class="count count-danger">
                            {browserBadge().unreadErrors > 99 ? "99+" : browserBadge().unreadErrors}
                          </span>
                        </Show>
                        <Show
                          when={
                            item.name === "Browser" &&
                            !browserBadge().aiControlling &&
                            browserBadge().unreadErrors === 0 &&
                            browserBadge().tabCount > 0
                          }
                        >
                          <span class="count">{browserBadge().tabCount}</span>
                        </Show>
                        <Show when={item.name === "Git" && activeGitTabBadgeCount() > 0}>
                          <span class="count">
                            {activeGitTabBadgeCount() > 99 ? "99+" : activeGitTabBadgeCount()}
                          </span>
                        </Show>
                        <Show
                          when={item.name === "Terminal" && activeBackgroundTasks().runningCount > 0}
                          fallback={
                            <Show when={item.name === "Terminal" && terminalCount() > 0}>
                              <span class="count">{terminalCount()}</span>
                            </Show>
                          }
                        >
                          <span class="count count-live">
                            <span class="count-pulse" aria-hidden="true" />
                            {activeBackgroundTasks().runningCount}
                          </span>
                        </Show>
                        <Show when={item.name === "Swarm" && (activeSwarmBadge()?.workingCount ?? 0) > 0}>
                          <span class="count count-live">
                            <span class="count-pulse" aria-hidden="true" />
                            {activeSwarmBadge()!.workingCount}
                          </span>
                        </Show>
                      </button>
                    )}
                  </For>
                </nav>

                {/* Preview Pane (Brain Artifacts, HTML & Images) */}
                <Show when={panelOpen() && tab() === "Preview"}>
                  <ArtifactPreviewPane
                    host={selectedHost()}
                    project={selectedPath() || undefined}
                    path={sidebarPreviewPath()}
                    recentItems={activePreviewRecentItems()}
                    onSelectPath={(path) => openInPreviewPane(path)}
                    onClearPath={() => setSidebarPreviewPath(null)}
                    onOpenModal={(path) => setArtifactModalPath(path)}
                    onOpenInEditor={(path) => openFileInEditor({ path })}
                    onOpenFileAtLine={(info) => openFileAtLine(info)}
                    onOpenSwarm={() => selectPanel("Swarm")}
                    onOpenConversation={(cid) => void openOrphanConversation(selectedHost(), cid)}
                    onOpenCustomization={(id) => openCustomizationInSettings(id, selectedHost())}
                    onOpenLightbox={setLightboxItem}
                  />
                </Show>

                {/* Built-in Browser Workbench (lazy loaded on first activation; stays mounted to sync per-session browser state) */}
                <Show when={browserActivated() || tab() === "Browser" || browserBadge().tabCount > 0 || browserBadge().aiControlling}>
                  <BrowserPanel
                    visible={panelOpen() && tab() === "Browser"}
                    sessionKey={chatKey()}
                    workspaceScopeKey={activeProjectScope() || chatKey()}
                    host={selectedHost()}
                    hostKind={current()?.kind}
                    preferredEngineMode={normalizeBrowserEngineMode(settings().browserEngineMode)}
                    expanded={browserExpanded()}
                    closeActiveTabSeq={closeBrowserTabSeq()}
                    aiActivitySeq={browserAiActivitySeq()}
                    browserMirrorPrefs={{
                      mirrorMode: normalizeBrowserMirrorMode(settings().browserMirrorMode),
                      customMirrorBase: settings().browserCustomMirrorBase ?? "",
                      downloadProxy: settings().browserDownloadProxy ?? "",
                    }}
                    detectedLocalServers={detectedLocalServers()}
                    openUrlRequest={browserOpenUrlRequest()}
                    disconnectingRemote={Boolean(disconnectingClientId())}
                    consumeSessionMigration={consumeBrowserSessionMigration}
                    waitForSessionMigration={waitForBrowserSessionMigration}
                    onToggleExpanded={() => setBrowserWideExpanded(!browserExpanded())}
                    onOpenBrowserSettings={() => openSettings("", "browser")}
                    onSaveBrowserMirrorPrefs={(patch) => void patchAppSettings(patch)}
                    onSwitchToLocalEnv={() => void switchToLocalEnvironment()}
                    onDisconnectRemoteClients={(clientId) => void handleDisconnectRemoteClient(clientId)}
                    onSendPromptToChat={(prompt) => void send(prompt)}
                    onPrefillChatPrompt={prefillChatPromptInComposer}
                    onCiteDebugContext={(citation) => appendBrowserDebugCitation(citation)}
                    onOpenSourceLocation={(sourceUrl, line, col) => {
                      if (!isConfiguredProject()) return;
                      const parsed = parseFileLocation(
                        line != null ? `${sourceUrl}:${line}${col != null ? `:${col}` : ""}` : sourceUrl,
                      );
                      if (parsed) openFileAtLine(parsed);
                    }}
                    onNotify={(text, kind) => showToast(text, kind ?? "info")}
                    onBadgeStateChange={setBrowserBadge}
                  />
                </Show>

                {/* Files (ProjectFiles workbenches preserved per host+project) */}
                <For each={workbenches()}>
                  {(item) => (
                    <ProjectFiles
                      host={item.host}
                      project={item.project}
                      roots={workspaceRootsFor(item.host, item.project)}
                      connected={
                        projectPaths(item.host).includes(item.project) &&
                        (sessions[hostKey(item.host)]?.phase === "online" || !!sessions[hostKey(item.host)]?.filesReady)
                      }
                      visible={
                        panelOpen() &&
                        tab() === "Files" &&
                        isConfiguredProject() &&
                        selectedHost() === item.host &&
                        selectedPath() === item.project
                      }
                      openFileRequest={
                        selectedHost() === item.host &&
                        selectedPath() === item.project &&
                        openFileRequest()?.host === item.host &&
                        openFileRequest()?.project === item.project
                          ? openFileRequest()
                          : null
                      }
                      sidebarModeRequest={
                        selectedHost() === item.host && selectedPath() === item.project
                          ? fileSidebarModeReq()
                          : null
                      }
                      onCiteSelections={(citations) => {
                        if (selectedHost() !== item.host || selectedPath() !== item.project) return;
                        appendComposerParts(citations.map((text) => ({ kind: "file", id: makeUid("file-tag"), text })));
                      }}
                      onCiteSelectedCode={(snippets) => {
                        if (selectedHost() === item.host && selectedPath() === item.project) appendCodeSelections(snippets);
                      }}
                      onRevealInExplorer={(path) => void revealInExplorer(item.host, path)}
                      onOpenInExternalEditor={(path, line) => void openInExternalEditor(item.host, path, line)}
                      onPreviewHtml={(path) => openInPreviewPane(path)}
                      onOpenLightbox={setLightboxItem}
                      mermaidLabels={mermaidBlockText}
                      codeFont={codeFontSettings()}
                      closeActiveTabSeq={closeFileTabSeq()}
                    />
                  )}
                </For>

                {/* Unified Git + Session Changes Panel */}
                <Show when={panelOpen() && tab() === "Git" && isConfiguredProject()}>
                  <section class="git-hub-panel" aria-label="Git">
                    <div class="git-hub-bar">
                      <div class="git-hub-segmented" role="tablist" aria-label="Git">
                        <button
                          type="button"
                          role="tab"
                          class="git-hub-seg-btn"
                          classList={{ "is-active": gitSubTab() === "repo" }}
                          aria-selected={gitSubTab() === "repo"}
                          onClick={() => {
                            gitSubTabManuallyChosen = true;
                            setGitSubTab("repo");
                          }}
                        >
                          <GitBranch size={ICON_SIZE.xs} aria-hidden="true" />
                          <span>{gitWorkbenchText.repoSubTab}</span>
                          <Show when={activeGitDirtyCount() > 0}>
                            <span class="git-hub-seg-count">
                              {activeGitDirtyCount() > 99 ? "99+" : activeGitDirtyCount()}
                            </span>
                          </Show>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          class="git-hub-seg-btn"
                          classList={{ "is-active": gitSubTab() === "changes" }}
                          aria-selected={gitSubTab() === "changes"}
                          onClick={() => {
                            gitSubTabManuallyChosen = true;
                            setGitSubTab("changes");
                          }}
                        >
                          <GitCompareArrows size={ICON_SIZE.xs} aria-hidden="true" />
                          <span>{gitWorkbenchText.changesSubTab}</span>
                          <Show when={effectiveDiffItems().length > 0}>
                            <span class="git-hub-seg-count">
                              {effectiveDiffItems().length > 99 ? "99+" : effectiveDiffItems().length}
                            </span>
                          </Show>
                        </button>
                      </div>

                      <Show when={gitSubTab() === "changes" && Boolean(matchingGitDiffPreview())}>
                        <button
                          type="button"
                          class="git-hub-back-btn"
                          title={gitWorkbenchText.backToRepoTitle}
                          onClick={returnToGitRepoFromPreview}
                        >
                          <ArrowLeft size={ICON_SIZE.xs} aria-hidden="true" />
                          <span>{gitWorkbenchText.backToRepo}</span>
                        </button>
                      </Show>
                    </div>

                    <div class="git-hub-body">
                      <div class="git-hub-pane" hidden={gitSubTab() !== "repo"}>
                        <GitPanel
                          host={selectedHost()}
                          project={selectedPath()}
                          roots={activeWorkspacePaths()}
                          visible={panelOpen() && tab() === "Git" && gitSubTab() === "repo"}
                          connected={canBrowse()}
                          onOpenFile={(path, rootPath) => openFileAtLine({ path, rootPath })}
                          onOpenGitDiff={(diff) => openGitDiffInReview(diff)}
                          onDraftCommitMessage={(diffSummary) => draftCommitMessageInComposer(diffSummary)}
                        />
                      </div>

                      <Show when={gitSubTab() === "changes"}>
                        <Show
                          when={(session().phase === "online" || Boolean(matchingGitDiffPreview())) && chatKey()}
                          keyed
                          fallback={
                            <div class="git-hub-offline">
                              <GitCompareArrows size={ICON_SIZE.lg} aria-hidden="true" />
                              <h3 class="git-hub-offline-title">{gitWorkbenchText.changesOfflineTitle}</h3>
                              <p class="git-hub-offline-desc">{gitWorkbenchText.changesOfflineDesc}</p>
                            </div>
                          }
                        >
                          {(key) => {
                            const [host, project] = JSON.parse(key) as [string, string, string];
                            const epoch = epochs.get(host);
                            return (
                              <DiffReview
                                host={host}
                                project={project}
                                roots={workspaceRootsFor(host, project)}
                                items={effectiveDiffItems()}
                                selectedPath={selectedDiffPath()}
                                embedded={true}
                                onOpenInEditor={(path) => openFileAtLine({ path })}
                                onAskAboutChange={(text) => {
                                  if (chatKey() !== key || !isConfiguredProject()) return;
                                  quoteTextToComposer(`${diffReviewText.askAboutChangePrompt}\n${text}`, true);
                                }}
                                onItems={(items) => {
                                  if (epochs.get(host) === epoch) {
                                    const agentOnly = items.filter((it) => !it.uri.startsWith("git://"));
                                    setChats(key, (previous) => ({
                                      ...previous,
                                      messages: previous?.messages ?? [],
                                      diffs: agentOnly,
                                    }));
                                    if (!items.some((it) => it.uri.startsWith("git://"))) {
                                      setGitDiffPreview(null);
                                    }
                                  }
                                }}
                                onClose={() => setInspector(false)}
                                codeFont={codeFontSettings()}
                              />
                            );
                          }}
                        </Show>
                      </Show>
                    </div>
                  </section>
                </Show>

                {/* Terminal */}
                <TerminalPanel
                  visible={panelOpen() && tab() === "Terminal"}
                  host={selectedHost()}
                  hostLabel={current()?.label}
                  hostKind={current()?.kind}
                  cwd={activeWorkspace()?.primaryPath || selectedPath()}
                  onCountChange={setTerminalCount}
                  onHostKeyPrompt={promptHostKeyTrust}
                  onOpenLocation={(host, project, location) => {
                    if (host !== selectedHost() || project !== selectedPath() || !isConfiguredProject()) return;
                    openFileInEditor(location);
                  }}
                  terminalSettings={terminalRuntimeSettings()}
                  closeActiveTabSeq={closeTerminalTabSeq()}
                  backgroundTasks={activeBackgroundTasks().tasks}
                  stoppingBackgroundTasks={stoppingBgTasks()}
                  selectedTaskRequest={terminalTaskReq()}
                  onJumpToMessage={(msgIdx) => jumpToMessage(msgIdx)}
                  onStopBackgroundTasks={() => void stopBackgroundTasks()}
                  onDetectLocalServers={recordTerminalDetectedServers}
                  onOpenInBrowser={openUrlInBuiltInBrowser}
                />

                {/* Usage & Overview */}
                <Show when={panelOpen() && tab() === "Usage"}>
                  <UsageOverview
                    embedded={true}
                    hosts={hosts()}
                    initialHost={selectedHost() || hosts()[0]?.alias || "local"}
                    isHostOnline={(alias) => sessions[hostKey(alias)]?.phase === "online"}
                    quotaForHost={(alias) => quotaByHost[hostKey(alias)] ?? null}
                    dashboardForHost={(alias) => usageDashboardByHost[hostKey(alias)] ?? null}
                    onRefreshHostDashboard={(alias, force) => refreshHostUsageDashboard(alias, force)}
                    onRefreshHostQuota={(alias) => refreshHostQuota(alias)}
                    activeConversationId={activePersistedCascade() || null}
                    cacheKeepaliveEnabled={Boolean(settings().cacheKeepaliveEnabled)}
                    autoCompactTokens={settings().autoCompactTokens ?? 0}
                    onToggleCacheKeepalive={(enabled) => void patchAppSettings({ cacheKeepaliveEnabled: enabled })}
                    onChangeAutoCompactTokens={(tokens) => void patchAppSettings({ autoCompactTokens: tokens })}
                    lastErrorDiagnosis={chat()?.lastErrorDiagnosis ?? null}
                    onDismissErrorDiagnosis={() => {
                      const k = chatKey();
                      if (chats[k]) setChats(k, "lastErrorDiagnosis", null);
                    }}
                    onOpenSettings={() => openSettings()}
                    onOpenDiagnostics={() => openSettings("", "diagnostics")}
                    onToggleExpand={() => openOverview({ subTab: "charts" })}
                    onConnect={(alias) => void connect(alias)}
                    onAccountLogin={(alias) => openAccountLogin(alias)}
                    onAccountLogout={(alias) => logoutHostAccount(alias)}
                    accountBusyHost={accountBusyHost()}
                  />
                </Show>

                {/* Swarm Board */}
                <Show
                  when={panelOpen() && tab() === "Swarm" && session().phase === "online" && isConfiguredProject() && chatKey()}
                  keyed
                >
                  <SwarmBoard
                    host={selectedHost()}
                    project={selectedPath()}
                    cascadeId={activePersistedCascade()}
                    ready={ready()}
                    busy={!!chat()?.pending}
                    embedded={true}
                    onLaunch={(prompt) => send(`/swarm ${prompt}`)}
                    onClose={() => setInspector(false)}
                  />
                </Show>

                {/* Placeholders when project not selected / offline */}
                <Show
                  when={
                    ((tab() === "Files" || tab() === "Git") && !isConfiguredProject()) ||
                    (tab() === "Swarm" && (!isConfiguredProject() || session().phase !== "online"))
                  }
                >
                  <div class="feature-placeholder">
                    <div class="emblem">
                      {tab() === "Files" ? (
                        <Folder size={25} />
                      ) : tab() === "Git" ? (
                        <GitBranch size={25} />
                      ) : (
                        <LayoutGrid size={25} />
                      )}
                    </div>
                    <h1>
                      {tab() === "Files"
                        ? ui("filesTitle")
                        : tab() === "Git"
                          ? zh.h12
                          : ui("swarmTitle")}
                    </h1>
                    <p>
                      {tab() !== "Swarm" || !isConfiguredProject()
                        ? ui("selectProject")
                        : session().phase === "signIn" || session().phase === "authorizing"
                          ? ui("swarmSignIn")
                          : ui("swarmConnectClient")}
                    </p>
                  </div>
                </Show>
                </div>
              </aside>
            </div>
          </div>
        </Show>

        {/* Create / Manage Workspace Dialog */}
        <WorkspaceModal
          mode={workspaceModal()}
          existingWorkspaces={workspaceModal() ? hostWorkspaces(workspaceModal()!.host.alias) : []}
          onClose={closeWorkspaceModal}
          onCreated={async (host, created) => {
            await refresh();
            setCollapsed(hostKey(host), false);
            openInWorkspace(
              host,
              created.primaryPath,
              host === selectedHost() && created.id === selectedWorkspaceId() ? selectedCascade() : "",
              created.id,
            );
            showToast(
              created.paths.length > 1
                ? `已创建多目录工作区「${created.name}」（${created.paths.length} 个目录）`
                : `已添加项目「${created.name}」`,
              "success",
            );
          }}
          onUpdated={async (host, updated) => {
            await applyUpdatedWorkspace(host, updated);
          }}
          onRequestDelete={(host, ws) => void deleteWorkspaceWithConfirm(host, ws)}
          runWithHostKeyRetry={runWithHostKeyRetry}
        />

        {/* Add / Edit SSH Host Modal */}
        <SshHostModal
          open={sshModalOpen()}
          editingHost={editingHost()}
          existingAliases={hosts().map((h) => h.alias)}
          onClose={() => {
            setSshModalOpen(false);
            setEditingHost(null);
          }}
          onSaved={async (saved, previousAlias) => {
            if (previousAlias) {
              finishDisconnect(previousAlias);
              if (selectedHost() === previousAlias) {
                setCallback("");
                if (previousAlias !== saved.alias) {
                  selectHost(saved.alias);
                }
              }
            }
            await refresh();
          }}
        />

        {/* SSH Host Key Fingerprint Confirmation Modal */}
        <HostKeyModal
          state={hostKeyModal()?.parsed ?? null}
          busy={hostKeyBusy()}
          error={hostKeyError()}
          onConfirm={confirmHostKey}
          onCancel={cancelHostKey}
        />

        {/* SSH Interactive / 2FA OTP Authentication Modal */}
        <SshAuthModal
          request={sshAuthQueue().current}
          queuedCount={sshAuthQueue().queue.length}
          busy={sshAuthBusy()}
          error={sshAuthError()}
          onSubmit={submitSshAuthPrompt}
          onCancel={cancelSshAuthPrompt}
        />

        {/* Global Search Modal (Ctrl+Alt+F) */}
        <GlobalSearchModal
          open={globalSearchOpen()}
          onClose={() => setGlobalSearchOpen(false)}
          shortcutCombo={shortcutCombo("globalSearch")}
          cachedConversations={allSearchableConversations()}
          onSearch={runGlobalConversationSearch}
          onSelectResult={(result) => {
            setGlobalSearchOpen(false);
            openSearchResult(result);
          }}
          enableShortcut={false}
        />

        {/* Account Sign-In / Switch Account Modal */}
        <AccountAuthModal
          host={accountAuthModalHost()}
          hostLabel={
            hosts().find((h) => h.alias === accountAuthModalHost())?.label ??
            accountAuthModalHost() ??
            undefined
          }
          currentAccountName={
            accountAuthModalHost()
              ? (quotaByHost[hostKey(accountAuthModalHost()!)]?.accountName ?? undefined)
              : undefined
          }
          currentEmail={
            accountAuthModalHost()
              ? (quotaByHost[hostKey(accountAuthModalHost()!)]?.email ?? undefined)
              : undefined
          }
          onClose={() => setAccountAuthModalHost(null)}
          onSignedIn={(host) => void handleAccountSignedIn(host, true)}
        />

        {/* Fullscreen Read-only Brain Artifact, Image & HTML Preview Modal */}
        <ArtifactViewerModal
          host={selectedHost()}
          project={selectedPath() || undefined}
          path={artifactModalPath()}
          onClose={() => setArtifactModalPath(null)}
          onOpenInEditor={(path) => {
            setArtifactModalPath(null);
            openFileInEditor({ path });
          }}
          onOpenFileAtLine={(info) => {
            const isPreviewTarget =
              isBrainArtifactPath(info.path) ||
              (Boolean(selectedPath()) &&
                (isImageFilePath(info.path) || (isHtmlFilePath(info.path) && !info.startLine)));
            if (isPreviewTarget) {
              const target = resolvePreviewTargetPath(info);
              openInPreviewPane(target);
              setArtifactModalPath(normalizePreviewPath(target) || target);
              return;
            }
            setArtifactModalPath(null);
            openFileAtLine(info);
          }}
          onOpenSwarm={() => {
            setArtifactModalPath(null);
            selectPanel("Swarm");
          }}
          onOpenConversation={(cid) => {
            setArtifactModalPath(null);
            void openOrphanConversation(selectedHost(), cid);
          }}
          onOpenCustomization={(id) => {
            setArtifactModalPath(null);
            openCustomizationInSettings(id, selectedHost());
          }}
          onOpenLightbox={setLightboxItem}
        />

        {/* Global Shared Image & Diagram Lightbox */}
        <LightboxModal
          item={lightboxItem()}
          onClose={() => setLightboxItem(null)}
          labels={lightboxText}
        />

        {/* Quick Open File Modal (Ctrl+P) */}
        <QuickOpenModal
          open={quickOpenVisible()}
          fileCandidates={fileCandidates}
          scope={activeFileCandidateScope()}
          recentFiles={activeRecentFiles()}
          onSelectFile={(location) => {
            setQuickOpenVisible(false);
            openFileAtLine(location);
          }}
          onClose={() => setQuickOpenVisible(false)}
        />

        {/* File Link Context Menu */}
        <ContextMenu
          open={Boolean(fileMenuState())}
          anchor={fileMenuState()?.anchor ?? null}
          items={fileMenuItems()}
          onClose={() => setFileMenuState(null)}
          ariaLabel={zh.ariaLabel3}
        />

        {/* Startup / Menu Environment Switcher Modal */}
        <EnvironmentPickerModal
          mode={envModalMode()}
          remoteSession={remoteSession()}
          remoteStatus={remoteStatus()}
          switchingId={envSwitchingId()}
          error={envSwitchError()}
          onSelectLocal={() => void switchToLocalEnvironment()}
          onSelectProfile={(profile) => void switchToRemoteProfile(profile)}
          onChangeStartupMode={(mode) => void updateRemoteStartupMode(mode)}
          onOpenManageRemote={openManageRemoteFromSwitcher}
          onClose={() => {
            setEnvSwitchError(null);
            setEnvModalMode(null);
          }}
        />

        {/* Global Confirm Dialog Host */}
        <ConfirmDialogHost />

        {/* Subtle Non-Intrusive Action Toast */}
        <Show when={toast()}>
          {(item) => (
            <div
              class={`ag-toast is-${item().kind}`}
              classList={{ "has-action": Boolean(item().action) }}
              role="status"
              aria-live="polite"
            >
              <span>{item().text}</span>
              <Show when={item().action}>
                {(action) => (
                  <button
                    type="button"
                    class="ag-toast-action"
                    onClick={() => {
                      setToast(null);
                      action().run();
                    }}
                  >
                    {action().label}
                  </button>
                )}
              </Show>
            </div>
          )}
        </Show>
      </div>
    </div>
  );
}

function AssistantTurnFooter(props: {
  copyText: string;
  isLast?: boolean;
  onQuote?: () => void;
  onAskBtw?: () => void;
  onForkHere?: () => void;
  tokensText?: string | null;
  durationText?: string | null;
  modelLabel?: string | null;
}) {
  const [copied, setCopied] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  onCleanup(() => {
    if (copyTimer !== null) window.clearTimeout(copyTimer);
  });

  const handleCopy = async () => {
    if (!props.copyText) return;
    if (!(await copyText(props.copyText))) return;
    setCopied(true);
    if (copyTimer !== null) window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      copyTimer = null;
      setCopied(false);
    }, 1600);
  };

  const metaItems = createMemo(() => {
    const out: string[] = [];
    if (props.tokensText) out.push(props.tokensText);
    if (props.durationText) out.push(props.durationText);
    if (props.modelLabel) out.push(props.modelLabel);
    return out;
  });

  return (
    <div
      class="ag-turn-footer"
      classList={{ "is-last": Boolean(props.isLast || copied()) }}
      role="toolbar"
      aria-label={assistantTimelineText.turnFooterAriaLabel}
    >
      <div class="ag-turn-footer-actions">
        <Show when={props.copyText}>
          <button
            type="button"
            class="ag-turn-footer-btn"
            classList={{ "is-copied": copied() }}
            title={copied() ? assistantTimelineText.turnFooterCopied : assistantTimelineText.turnFooterCopy}
            aria-label={copied() ? assistantTimelineText.turnFooterCopied : assistantTimelineText.turnFooterCopy}
            onClick={() => void handleCopy()}
          >
            <Show when={copied()} fallback={<Copy size={ICON_SIZE.xs} aria-hidden="true" />}>
              <Check size={ICON_SIZE.xs} aria-hidden="true" />
            </Show>
            <span>{copied() ? assistantTimelineText.turnFooterCopied : assistantTimelineText.turnFooterCopy}</span>
          </button>
        </Show>
        <Show when={props.onQuote}>
          <button
            type="button"
            class="ag-turn-footer-btn"
            title={assistantTimelineText.turnFooterQuote}
            aria-label={assistantTimelineText.turnFooterQuote}
            onClick={() => props.onQuote?.()}
          >
            <Quote size={ICON_SIZE.xs} aria-hidden="true" />
            <span>{assistantTimelineText.turnFooterQuote}</span>
          </button>
        </Show>
        <Show when={props.onAskBtw}>
          <button
            type="button"
            class="ag-turn-footer-btn"
            title={assistantTimelineText.turnFooterAskBtw}
            aria-label={assistantTimelineText.turnFooterAskBtw}
            onClick={() => props.onAskBtw?.()}
          >
            <CornerDownRight size={ICON_SIZE.xs} aria-hidden="true" />
            <span>{assistantTimelineText.turnFooterAskBtw}</span>
          </button>
        </Show>
        <Show when={props.onForkHere}>
          <button
            type="button"
            class="ag-turn-footer-btn"
            title={assistantTimelineText.turnFooterFork}
            aria-label={assistantTimelineText.turnFooterFork}
            onClick={() => props.onForkHere?.()}
          >
            <GitFork size={ICON_SIZE.xs} aria-hidden="true" />
            <span>{assistantTimelineText.turnFooterFork}</span>
          </button>
        </Show>
      </div>
      <Show when={metaItems().length > 0}>
        <div class="ag-turn-footer-meta">
          <For each={metaItems()}>
            {(item, i) => (
              <>
                <Show when={i() > 0}>
                  <span class="ag-turn-footer-sep" aria-hidden="true">·</span>
                </Show>
                <span class="ag-turn-footer-meta-item" title={item}>
                  {item}
                </span>
              </>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function AssistantActivityTrace(props: { activities: HistoryActivityItem[]; toolCount: number; folds: ReadingFolds }) {
  const open = () => props.folds.read("activity");
  const summary = () => {
    const commentaryCount = props.activities.filter((a) => a.kind === "commentary").length;
    if (props.toolCount > 0 && commentaryCount > 0) {
      return zh.summary(props.toolCount, commentaryCount);
    }
    if (props.toolCount > 0) {
      return zh.summary2(props.toolCount);
    }
    return zh.summary3(props.activities.length);
  };

  return (
    <div class="activity-trace">
      <button
        type="button"
        class="activity-toggle"
        classList={{ open: open() }}
        aria-expanded={open()}
        onClick={() => props.folds.write("activity", !open())}
      >
        <ChevronRight size={12} />
        <span>{summary()}</span>
      </button>
      <Show when={open()}>
        <div class="activity-list">
          <For each={props.activities}>
            {(item) => (
              <Show
                when={item.kind === "tool"}
                fallback={<div class="activity-commentary">{item.text}</div>}
              >
                <div class="activity-tool">{item.text}</div>
              </Show>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function SwitchPhase(props: {
  phase: Phase;
  kind?: TargetKind;
  connect: () => unknown;
  add: () => unknown;
  newChat?: () => unknown;
  canNewChat?: boolean;
  open: () => unknown;
  submit: () => unknown;
  manageLs: () => unknown;
  callback: string;
  setCallback: (value: string) => unknown;
}) {
  return (
    <>
      <Show when={props.phase === "offline"}>
        <p>{t.empty.offlineDescription(props.kind)}</p>
        <div class="empty-actions">
          <button class="primary" onClick={props.connect}>
            {t.empty.connectAction(props.kind)} <ArrowRight size={16} />
          </button>
          <button type="button" class="secondary" onClick={props.manageLs}>
            <Wrench size={14} /> {t.empty.manageClientLs}
          </button>
        </div>
      </Show>
      <Show when={props.phase === "connecting" || props.phase === "starting"}>
        <p>{t.empty.startingDescription(props.kind)}</p>
        <div class="progress">
          <span class="status-dot connecting" /> {t.phase[props.phase]}…
        </div>
      </Show>
      <Show when={props.phase === "online"}>
        <p>{t.empty.onlineNoProjectDescription(props.kind)}</p>
        <div class="empty-actions">
          <button class="primary" onClick={props.add}>
            <FolderPlus size={16} /> {t.sidebar.addProjectFolder}
          </button>
          <Show when={props.newChat}>
            <button type="button" class="secondary" disabled={!props.canNewChat} onClick={props.newChat}>
              <Plus size={15} /> {t.sidebar.newChat}
            </button>
          </Show>
        </div>
      </Show>
      <Show when={props.phase === "signIn" || props.phase === "authorizing"}>
        <form
          class="login"
          onSubmit={(event) => {
            event.preventDefault();
            void props.submit();
          }}
        >
          <p>{t.empty.signInDescription}</p>
          <button type="button" class="secondary" onClick={props.open}>
            {t.empty.openGoogleSignIn} <ArrowRight size={15} />
          </button>
          <label for="oauth">{t.empty.callbackUrlLabel}</label>
          <input
            id="oauth"
            type="password"
            autocomplete="off"
            spellcheck={false}
            placeholder={t.empty.callbackUrlPlaceholder}
            value={props.callback}
            onInput={(event) => props.setCallback(event.currentTarget.value)}
          />
          <button class="primary" disabled={!props.callback.trim() || props.phase === "authorizing"}>
            {props.phase === "authorizing" ? t.empty.signingIn : t.empty.completeSignIn}
          </button>
          <span class="auth-note">
            <CircleHelp size={14} /> {t.empty.authNote(props.kind)}
          </span>
        </form>
      </Show>
    </>
  );
}

initPlatform();
initTheme();
render(() => <App />, document.getElementById("root")!);
