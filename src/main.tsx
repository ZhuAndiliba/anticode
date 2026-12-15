import { Channel, invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Bug,
  ChevronRight,
  CircleHelp,
  Code2,
  Compass,
  Folder,
  FolderPlus,
  GitCompareArrows,
  History,
  LayoutGrid,
  ListChecks,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Terminal,
  Trash2,
  Unplug,
  Wrench,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import { ApprovalCard, approvalKey, type PendingApproval } from "./components/ApprovalCard";
import { AppUpdater } from "./components/AppUpdater";
import { ChatComposer } from "./components/ChatComposer";
import { ChatMinimap, type MinimapItem } from "./components/ChatMinimap";
import { ConfirmDialogHost, askConfirm } from "./components/ConfirmDialog";
import { DiffReview, type FileDiffItem } from "./components/DiffReview";
import { HostKeyModal, parseHostKeyError } from "./components/HostKeyModal";
import { extractNextButtons, MarkdownMessage } from "./components/MarkdownMessage";
import { ResizeHandle } from "./components/ResizeHandle";
import { HostKindIcon, SettingsView } from "./components/SettingsView";
import { SshHostModal } from "./components/SshHostModal";
import { TerminalPanel } from "./components/TerminalPanel";
import { ThemeToggle } from "./components/ThemeToggle";
import { MessageCopyButton, ThinkingDots } from "./components/ThinkingDots";
import { UsagePanel } from "./components/UsagePanel";
import { locale, t as reviewText, ui } from "./i18n";
import { editorText, formatRelativeTime, messages as t, serverUpdate } from "./locales/zh-CN";
import ProjectFiles from "./project-files";
import { SwarmBoard } from "./SwarmBoard";
import { initTheme } from "./theme";
import {
  hostEndpointSummary,
  hostKindLabel,
  parseOfficialConflictError,
  type AppSettings,
  type ConversationSummary,
  type DataDirMode,
  type Host,
  type HostReadiness,
  type HostSessionState,
  type OfficialConflict,
  type ParsedHostKeyError,
  type Phase,
  type Sidebar,
  type TargetKind,
} from "./types";
import "./style.css";

type Model = { id: string; label: string };
type HistoryActivityItem = { kind: string; text: string };
type Message = {
  role: "you" | "assistant" | "error";
  text: string;
  cancelled?: boolean;
  activities?: HistoryActivityItem[];
  toolCount?: number;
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
};
type LoadedConversation = {
  cascadeId: string;
  status: string;
  stepCount: number;
  messages: Message[];
  workspacePaths?: string[];
};
type ChatEvent =
  | { type: "started"; cascadeId: string }
  | { type: "reply"; text: string }
  | { type: "approvals"; items: PendingApproval[] }
  | { type: "diffs"; items: FileDiffItem[] }
  | { type: "cancelled" };

type HostKeyQueueItem = {
  parsed: ParsedHostKeyError;
  resolve: (trusted: boolean) => void;
};

const NEW_CHAT_KEY = "__new__";
const STORAGE_WORKSPACE_MODE = "ag-workspace-mode";
const STORAGE_RAIL_WIDTH = "ag-rail-width";
const STORAGE_INSPECTOR_WIDTH = "ag-inspector-width";
const STORAGE_IDE_CHAT_WIDTH = "ag-ide-chat-width";
const DEFAULT_RAIL_WIDTH = 244;
const DEFAULT_INSPECTOR_WIDTH = 460;
const DEFAULT_IDE_CHAT_WIDTH = 420;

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
const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const normalizePath = (path: string) => {
  const trimmed = path.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const slash = trimmed.replace(/\\/g, "/");
    const drive = slash[0].toUpperCase();
    const rest = slash.slice(2).replace(/\/+$/, "");
    return rest ? `${drive}:${rest}` : `${drive}:/`;
  }
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
};
const makeChatKey = (host: string, path: string, cascadeId: string) =>
  JSON.stringify([host, path, cascadeId || NEW_CHAT_KEY]);

// Encode host aliases so inherited and reserved Solid store keys remain usable.
const hostKey = (alias: string) => JSON.stringify(alias);

function OrbitMark() {
  return (
    <svg class="orbit-mark" viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <ellipse cx="16" cy="16" rx="8" ry="16" transform="rotate(43 16 16)" />
      <ellipse cx="16" cy="16" rx="8" ry="16" transform="rotate(43 16 16) translate(0 -5)" />
    </svg>
  );
}

function App() {
  document.documentElement.lang = locale;
  document.title = ui("appTitle");

  const [hosts, setHosts] = createSignal<Host[]>([]);
  const [projects, setProjects] = createSignal<Record<string, string[]>>({});
  const [settings, setSettings] = createSignal<AppSettings>({
    autoConnect: true,
    defaultTarget: "local",
    dataDirMode: "shared",
    hostDataDirModes: {},
  });
  const [stoppingConflictHost, setStoppingConflictHost] = createSignal("");
  const [renaming, setRenaming] = createSignal<{ host: string; conv: ConversationSummary } | null>(null);
  const [renameDraft, setRenameDraft] = createSignal("");
  const [renameBusy, setRenameBusy] = createSignal(false);
  const [renameError, setRenameError] = createSignal("");
  const pendingResume = new Map<string, { projectPath: string; conv: ConversationSummary }>();
  const [selectedHost, selectHost] = createSignal("");
  const [selectedPath, selectPath] = createSignal("");
  const [selectedCascade, selectCascade] = createSignal("");
  const [view, setView] = createSignal<"workspace" | "settings">("workspace");
  const [settingsLsTarget, setSettingsLsTarget] = createSignal("");

  const [sshModalOpen, setSshModalOpen] = createSignal(false);
  const [editingHost, setEditingHost] = createSignal<Host | null>(null);

  const [hostKeyModal, setHostKeyModal] = createSignal<HostKeyQueueItem | null>(null);
  const [hostKeyBusy, setHostKeyBusy] = createSignal(false);
  const [hostKeyError, setHostKeyError] = createSignal("");
  const hostKeyQueue: HostKeyQueueItem[] = [];

  const [collapsed, setCollapsed] = createStore<Record<string, boolean>>({});
  const [sessions, setSessions] = createStore<Record<string, HostSessionState>>({});
  const [history, setHistory] = createStore<
    Record<string, { items: ConversationSummary[]; loading?: boolean; error?: string }>
  >({});
  const [chats, setChats] = createStore<Record<string, Chat>>({});
  const [adding, setAdding] = createSignal("");
  const [newPath, setNewPath] = createSignal("");
  const [projectError, setProjectError] = createSignal("");
  const [addingBusy, setAddingBusy] = createSignal(false);
  const [importError, setImportError] = createSignal("");
  const [callback, setCallback] = createSignal("");
  const [drafts, setDrafts] = createStore<Record<string, string>>({});
  const [workbenches, setWorkbenches] = createSignal<{ host: string; project: string }[]>([]);
  const [workspaceMode, setWorkspaceMode] = createSignal<"agent" | "ide">(readStoredMode());
  const [railWidth, setRailWidth] = createSignal<number>(
    readStoredWidth(STORAGE_RAIL_WIDTH, DEFAULT_RAIL_WIDTH, 196, 340),
  );
  const [inspectorWidth, setInspectorWidth] = createSignal<number>(
    readStoredWidth(STORAGE_INSPECTOR_WIDTH, DEFAULT_INSPECTOR_WIDTH, 300, 820),
  );
  const [ideChatWidth, setIdeChatWidth] = createSignal<number>(
    readStoredWidth(STORAGE_IDE_CHAT_WIDTH, DEFAULT_IDE_CHAT_WIDTH, 320, 680),
  );
  const [query, setQuery] = createSignal("");
  const [tab, setTab] = createSignal<"Files" | "Changes" | "Terminal" | "Swarm" | "Usage">(
    readStoredMode() === "ide" ? "Files" : "Changes",
  );
  const [inspector, setInspector] = createSignal(window.innerWidth >= 1050);
  const [terminalCount, setTerminalCount] = createSignal(0);
  const [messageListEl, setMessageListEl] = createSignal<HTMLDivElement | undefined>();

  const panelOpen = () => workspaceMode() === "ide" || inspector();
  const filesVisible = () => view() === "workspace" && panelOpen() && tab() === "Files";

  let dialogTrigger: HTMLElement | undefined;
  let openProjectButton: HTMLButtonElement | undefined;
  let composerInputRef: HTMLTextAreaElement | undefined;
  let loadSeq = 0;
  let didAutoConnect = false;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const conflictTimers = new Map<string, ReturnType<typeof setInterval>>();
  const dismissedRuntimeConflict = new Map<string, number>();
  const epochs = new Map<string, number>();

  const projectPaths = (alias: string): string[] => (Object.hasOwn(projects(), alias) ? projects()[alias] : []);
  const matches = (value: string) => value.toLowerCase().includes(query().trim().toLowerCase());
  const current = createMemo(() => hosts().find((host) => host.alias === selectedHost()));
  const addingHost = createMemo(() => hosts().find((host) => host.alias === adding()));
  const session = () => sessions[hostKey(selectedHost())] ?? { phase: "offline" as Phase };
  const hostHistory = (host: string) => history[hostKey(host)] ?? { items: [] };
  const visibleHosts = createMemo(() =>
    hosts().filter(
      (host) =>
        matches(host.label) ||
        matches(host.alias) ||
        projectPaths(host.alias).some(matches) ||
        hostHistory(host.alias).items.some((conv) => matches(conv.title)),
    ),
  );

  createEffect(() => {
    if (!panelOpen() || tab() !== "Files" || !isConfiguredProject()) return;
    const host = selectedHost(),
      project = selectedPath();
    setWorkbenches((items) =>
      items.some((item) => item.host === host && item.project === project) ? items : [...items, { host, project }],
    );
  });

  const chatKey = () => makeChatKey(selectedHost(), selectedPath(), selectedCascade());
  const chat = () => chats[chatKey()];
  const isConfiguredProject = createMemo(() => {
    const host = selectedHost();
    const path = selectedPath();
    return !!path && projectPaths(host).includes(path);
  });
  const activeConversation = createMemo(() => {
    const id = selectedCascade();
    if (!id) return undefined;
    return hostHistory(selectedHost()).items.find((item) => item.cascadeId === id);
  });
  const activeTitle = createMemo(() => {
    const conv = activeConversation();
    if (conv) return conv.title || t.sidebar.untitledConversation;
    return selectedCascade() ? t.sidebar.untitledConversation : t.chat.newConversationTitle;
  });
  const canChat = () => isConfiguredProject() || Boolean(selectedCascade());
  const ready = () => session().phase === "online" && !!session().model && canChat();
  const canBrowse = () => isConfiguredProject() && (session().phase === "online" || !!session().filesReady);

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
      setHostKeyError(`保存主机指纹失败：${String(err)}`);
      setHostKeyBusy(false);
    }
  }

  function cancelHostKey() {
    const currentItem = hostKeyModal();
    if (!currentItem || hostKeyBusy()) return;
    currentItem.resolve(false);
    advanceHostKeyQueue();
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
          throw new Error("已取消 SSH 主机指纹验证");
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

  function openSettings(lsTarget = "") {
    setSettingsLsTarget(lsTarget);
    setView("settings");
  }

  function selectPanel(name: "Files" | "Changes" | "Terminal" | "Swarm" | "Usage") {
    setTab(name);
    setInspector(true);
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
      const next = clampNumber(prev + delta, 196, 340);
      writeStorage(STORAGE_RAIL_WIDTH, String(next));
      return next;
    });
  }

  function resetRail() {
    setRailWidth(DEFAULT_RAIL_WIDTH);
    writeStorage(STORAGE_RAIL_WIDTH, String(DEFAULT_RAIL_WIDTH));
  }

  function resizeWorkspaceSplit(delta: number) {
    if (workspaceMode() === "ide") {
      setIdeChatWidth((prev) => {
        const next = clampNumber(prev - delta, 320, 680);
        writeStorage(STORAGE_IDE_CHAT_WIDTH, String(next));
        return next;
      });
    } else {
      setInspectorWidth((prev) => {
        const next = clampNumber(prev - delta, 300, 820);
        writeStorage(STORAGE_INSPECTOR_WIDTH, String(next));
        return next;
      });
    }
  }

  function resetWorkspaceSplit() {
    if (workspaceMode() === "ide") {
      setIdeChatWidth(DEFAULT_IDE_CHAT_WIDTH);
      writeStorage(STORAGE_IDE_CHAT_WIDTH, String(DEFAULT_IDE_CHAT_WIDTH));
    } else {
      setInspectorWidth(DEFAULT_INSPECTOR_WIDTH);
      writeStorage(STORAGE_INSPECTOR_WIDTH, String(DEFAULT_INSPECTOR_WIDTH));
    }
  }

  function conversationsForProject(host: string, projectPath: string): ConversationSummary[] {
    const target = normalizePath(projectPath);
    const hostInfo = hosts().find((h) => h.alias === host);
    return hostHistory(host).items.filter(
      (item) =>
        !item.archived &&
        item.workspacePaths.some((p) => normalizePath(p) === target) &&
        (matches(hostInfo?.label ?? host) || matches(host) || matches(projectPath) || matches(item.title)),
    );
  }

  function unmappedConversations(host: string): ConversationSummary[] {
    const configured = new Set(projectPaths(host).map(normalizePath));
    return hostHistory(host).items.filter(
      (item) => !item.archived && !item.workspacePaths.some((p) => configured.has(normalizePath(p))),
    );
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
      if (result.settings) {
        setSettings(result.settings);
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

      if (!didAutoConnect) {
        didAutoConnect = true;
        if (result.settings?.autoConnect && defaultHost) {
          open(defaultHost.alias, result.projects[defaultHost.alias]?.[0] ?? "");
          void connect(defaultHost.alias);
        } else if (!result.hosts.some((host) => host.alias === selectedHost())) {
          const alias = defaultHost?.alias ?? result.hosts[0]?.alias ?? "";
          open(alias, result.projects[alias]?.[0] ?? "");
        }
      } else if (!result.hosts.some((host) => host.alias === selectedHost())) {
        const alias = defaultHost?.alias ?? result.hosts[0]?.alias ?? "";
        open(alias, result.projects[alias]?.[0] ?? "");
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

  onMount(() => {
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

    void refresh();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === "`") {
        event.preventDefault();
        if (view() === "settings") {
          setView("workspace");
          setTab("Terminal");
          setInspector(true);
        } else if (workspaceMode() === "ide") {
          setTab(tab() === "Terminal" ? "Files" : "Terminal");
        } else if (inspector() && tab() === "Terminal") {
          setInspector(false);
        } else {
          setTab("Terminal");
          setInspector(true);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener("keydown", onKeyDown);
    });
  });
  onCleanup(() => {
    timers.forEach(clearTimeout);
    conflictTimers.forEach(clearInterval);
  });

  function open(alias: string, path = "", cascadeId = "") {
    selectHost(alias);
    selectPath(path);
    selectCascade(cascadeId);
    setCallback("");
  }

  function openInWorkspace(alias: string, path = "", cascadeId = "") {
    open(alias, path, cascadeId);
    setView("workspace");
  }

  function startNewChat(host = selectedHost(), path = selectedPath()) {
    if (!host || !path) return;
    openInWorkspace(host, path, "");
    setChats(makeChatKey(host, path, ""), {
      messages: [],
      loading: false,
      pending: false,
      stopping: false,
      error: undefined,
      approvals: [],
      diffs: [],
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
      if (sessions[hostKey(host)]?.phase !== "online" || sessions[hostKey(host)]?.dataDirMode !== "shared") {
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
    for (const key of Object.keys(chats)) {
      if ((JSON.parse(key) as string[])[0] === host) {
        setChats(key, { messages: [], pending: false, stopping: false, error: undefined, approvals: [], diffs: [] });
      }
    }
    if (selectedHost() === host && tab() === "Changes") setInspector(false);
  }

  function finishDisconnect(host: string) {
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
      languageServerVersion: undefined,
      languageServerUpdate: null,
      upgrading: false,
    });
    setHistory(hostKey(host), { items: hostHistory(host).items, loading: false, error: undefined });
    if (selectedHost() === host) {
      selectCascade("");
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
        });
      }
    }
  }

  async function loadHistory(host: string, epoch = epochs.get(host), forceRefresh = false) {
    if (epochs.get(host) !== epoch) return;
    setHistory(hostKey(host), { items: hostHistory(host).items, loading: true, error: undefined });
    try {
      const items = await invoke<ConversationSummary[]>("list_conversations", { host, forceRefresh });
      if (epochs.get(host) === epoch) {
        setHistory(hostKey(host), { items, loading: false, error: undefined });
        try {
          const syncedProjects = await invoke<string[]>("list_host_projects", { host });
          if (epochs.get(host) === epoch && syncedProjects.length > 0) {
            setProjects((prev) => ({ ...prev, [host]: syncedProjects }));
          }
        } catch {
          // Ignore non-fatal project sync refresh error
        }
      }
    } catch (error) {
      if (epochs.get(host) === epoch) {
        setHistory(hostKey(host), { items: hostHistory(host).items, loading: false, error: String(error) });
      }
    }
  }

  async function resumeConversation(host: string, projectPath: string, conv: ConversationSummary) {
    const resolvedPath = projectPath || conv.workspacePaths[0] || "";
    openInWorkspace(host, resolvedPath, conv.cascadeId);
    const currentPhase = sessions[hostKey(host)]?.phase ?? "offline";
    if (currentPhase !== "online") {
      pendingResume.set(host, { projectPath: resolvedPath, conv });
      if (currentPhase === "offline" && !sessions[hostKey(host)]?.conflict) {
        void connect(host);
      }
      return;
    }
    pendingResume.delete(host);
    const key = makeChatKey(host, resolvedPath, conv.cascadeId);
    const epoch = epochs.get(host);
    const seq = ++loadSeq;
    const hadMessages = (chats[key]?.messages?.length ?? 0) > 0;
    setChats(key, {
      cascadeId: conv.cascadeId,
      messages: chats[key]?.messages ?? [],
      loading: !hadMessages,
      pending: chats[key]?.pending ?? false,
      error: undefined,
    });
    if (hadMessages) {
      scroll(true);
    }
    try {
      const loaded = await invoke<LoadedConversation>("load_conversation", {
        host,
        cascadeId: conv.cascadeId,
        project: resolvedPath || null,
      });
      if (epochs.get(host) !== epoch || seq !== loadSeq) return;
      const finalPath = resolvedPath || loaded.workspacePaths?.[0] || "";
      const finalKey = makeChatKey(host, finalPath, conv.cascadeId);
      if (finalPath && finalPath !== resolvedPath) {
        openInWorkspace(host, finalPath, conv.cascadeId);
      }
      setChats(finalKey, {
        cascadeId: loaded.cascadeId,
        messages: loaded.messages,
        loading: false,
        pending: chats[finalKey]?.pending ?? false,
        error: undefined,
      });
      scroll(true);
    } catch (error) {
      if (epochs.get(host) !== epoch || seq !== loadSeq) return;
      setChats(key, {
        cascadeId: conv.cascadeId,
        messages: chats[key]?.messages ?? [],
        loading: false,
        pending: false,
        error: String(error),
      });
    }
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

  async function togglePinConversation(event: MouseEvent, host: string, conv: ConversationSummary) {
    event.stopPropagation();
    const epoch = epochs.get(host);
    const nextPinned = !conv.pinned;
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

  function openRenameConversation(event: MouseEvent, host: string, conv: ConversationSummary) {
    event.stopPropagation();
    setRenaming({ host, conv });
    setRenameDraft(conv.title || "");
    setRenameError("");
  }

  function closeRenameConversation() {
    setRenaming(null);
    setRenameError("");
  }

  async function submitRenameConversation(event: SubmitEvent) {
    event.preventDefault();
    const target = renaming();
    if (!target) return;
    const title = renameDraft().trim();
    if (!title) {
      setRenameError("会话标题不能为空。");
      return;
    }
    const { host, conv } = target;
    const epoch = epochs.get(host);
    setRenameBusy(true);
    setRenameError("");
    try {
      const updated = await invoke<ConversationSummary | null>("update_conversation", {
        host,
        cascadeId: conv.cascadeId,
        title,
      });
      if (epochs.get(host) === epoch) {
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
      }
      closeRenameConversation();
    } catch (error) {
      setRenameError(String(error));
    } finally {
      setRenameBusy(false);
    }
  }

  async function deleteConversation(event: MouseEvent, host: string, conv: ConversationSummary) {
    event.stopPropagation();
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
      if (selectedHost() === host && selectedCascade() === conv.cascadeId) {
        selectCascade("");
      }
    } catch (error) {
      if (epochs.get(host) === epoch) {
        setHistory(hostKey(host), "error", String(error));
      }
    }
  }

  async function poll(host: string, epoch: number, attempt = 0) {
    if (epochs.get(host) !== epoch) return;
    try {
      const status = await invoke<HostReadiness>("host_status", { host });
      const { phase } = status;
      if (epochs.get(host) !== epoch) return;
      setSessions(hostKey(host), status);
      if (phase === "online") {
        const models = await invoke<Model[]>("model_catalog", { host });
        if (epochs.get(host) === epoch) {
          setSessions(hostKey(host), { models, model: models[0]?.id, error: undefined, conflict: null });
          void loadHistory(host, epoch);
          if (status.dataDirMode === "shared") {
            startConflictWatcher(host, epoch);
          }
          const queued = pendingResume.get(host);
          if (queued) {
            pendingResume.delete(host);
            void resumeConversation(host, queued.projectPath, queued.conv);
          }
        }
      } else if (phase !== "signIn" && attempt < 12) {
        timers.set(host, setTimeout(() => void poll(host, epoch, attempt + 1), 1100));
      } else if (phase !== "signIn") {
        setSessions(hostKey(host), {
          phase: phase === "authorizing" ? "signIn" : phase,
          error: t.empty.hostNotReadyError,
        });
      }
    } catch (error) {
      if (epochs.get(host) === epoch) setSessions(hostKey(host), { error: String(error) });
    }
  }

  async function connect(host: string, options?: { isolated?: boolean }) {
    clearPoll(host);
    const epoch = (epochs.get(host) ?? 0) + 1;
    epochs.set(host, epoch);
    dismissedRuntimeConflict.delete(host);
    setSessions(hostKey(host), {
      phase: "connecting",
      filesReady: false,
      error: undefined,
      conflict: null,
      runtimeConflict: null,
      models: undefined,
      model: undefined,
      dataDirMode: undefined,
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
      title: "停止官方后台语言服务器",
      message: `确定要停止 ${hostLabel} 上的官方后台语言服务器（${conflict.process}，PID ${conflict.pid}）并重试共享模式连接吗？\n\n仅会向该后台语言服务器进程发送终止信号，不会关闭你的其他应用窗口。`,
      confirmLabel: "停止并连接",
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
      setSessions(hostKey(host), "error", `停止官方后台 LS 失败：${String(error)}`);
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
      settings: { ...currentSettings, hostDataDirModes: nextMap },
    });
    setSettings(saved);
    if (connectNow) {
      setSessions(hostKey(host), "conflict", null);
      await connect(host);
    }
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
      resetHostChats(host);
      if (selectedHost() === host) selectCascade("");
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

  function showAdd(host: string, initialPath = "") {
    dialogTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    setAdding(host);
    setNewPath(initialPath);
    setProjectError("");
  }

  function closeAdd() {
    const trigger = dialogTrigger;
    setAdding("");
    queueMicrotask(() => (trigger?.isConnected ? trigger : openProjectButton)?.focus());
  }

  async function addProject(event: SubmitEvent) {
    event.preventDefault();
    const host = adding();
    const path = newPath().trim();
    setAddingBusy(true);
    setProjectError("");
    try {
      await invoke("add_project", { host, path });
      await refresh();
      setCollapsed(hostKey(host), false);
      openInWorkspace(host, path, selectedCascade());
      closeAdd();
    } catch (error) {
      setProjectError(String(error));
    } finally {
      setAddingBusy(false);
    }
  }

  function scroll(force = false) {
    const snap = () => {
      const el = messageListEl();
      if (!el) return;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (force || distanceFromBottom < 180) {
        el.scrollTop = el.scrollHeight;
      }
    };
    requestAnimationFrame(() => {
      snap();
      if (force) requestAnimationFrame(snap);
    });
  }

  const minimapItems = createMemo<MinimapItem[]>(() => {
    const msgs = chat()?.messages ?? [];
    const items: MinimapItem[] = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.text || m.cancelled) {
        items.push({ index: i, role: m.role, text: m.text });
      }
    }
    return items;
  });

  function jumpToMessage(index: number) {
    const target = messageListEl()?.querySelector(`[data-msg-index="${index}"]`);
    target?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  async function send(override?: string): Promise<boolean> {
    const host = selectedHost();
    const project = selectedPath();
    const initialCascade = selectedCascade();
    let activeKey = makeChatKey(host, project, initialCascade);
    const text = (override ?? drafts[activeKey])?.trim();
    const model = session().model;
    if (!text || !model || !ready() || chats[activeKey]?.pending) return false;

    const epoch = epochs.get(host);
    const nextMessages: Message[] = [
      ...(chats[activeKey]?.messages ?? []),
      { role: "you", text },
      { role: "assistant", text: "" },
    ];
    setChats(activeKey, {
      cascadeId: initialCascade || undefined,
      messages: nextMessages,
      loading: false,
      error: undefined,
      pending: true,
      stopping: false,
      approvals: [],
    });
    if (!override) setDrafts(activeKey, "");
    scroll(true);

    const channel = new Channel<ChatEvent>();
    channel.onmessage = (event) => {
      if (epochs.get(host) !== epoch) return;
      if (event.type === "started" && event.cascadeId) {
        const nextKey = makeChatKey(host, project, event.cascadeId);
        if (nextKey !== activeKey) {
          const snapshot = chats[activeKey];
          setChats(nextKey, {
            cascadeId: event.cascadeId,
            messages: [...(snapshot?.messages ?? nextMessages)],
            loading: false,
            pending: true,
            stopping: snapshot?.stopping,
            approvals: snapshot?.approvals ?? [],
            diffs: snapshot?.diffs ?? [],
            error: snapshot?.error,
          });
          setChats(activeKey, {
            messages: [],
            loading: false,
            pending: false,
            stopping: false,
            approvals: [],
            diffs: [],
            error: undefined,
          });
          activeKey = nextKey;
          if (selectedHost() === host && selectedPath() === project && selectedCascade() === initialCascade) {
            selectCascade(event.cascadeId);
          }
          void loadHistory(host, epoch);
        }
        return;
      }
      const len = chats[activeKey]?.messages.length ?? nextMessages.length;
      switch (event.type) {
        case "reply":
          setChats(activeKey, "messages", len - 1, "text", event.text);
          break;
        case "approvals":
          setChats(activeKey, "approvals", event.items);
          break;
        case "diffs":
          setChats(activeKey, "diffs", event.items);
          return;
        case "cancelled":
          setChats(activeKey, "messages", len - 1, "cancelled", true);
          break;
      }
      if (chatKey() === activeKey) scroll();
    };

    try {
      const returnedCascadeId = await invoke<string>("send_message", {
        host,
        project,
        model,
        text,
        cascadeId: initialCascade || null,
        onUpdate: channel,
      });
      if (epochs.get(host) === epoch && returnedCascadeId) {
        const finalKey = makeChatKey(host, project, returnedCascadeId);
        if (finalKey !== activeKey) {
          const snapshot = chats[activeKey];
          setChats(finalKey, {
            cascadeId: returnedCascadeId,
            messages: [...(snapshot?.messages ?? nextMessages)],
            loading: false,
            pending: false,
            stopping: false,
            approvals: [],
            diffs: snapshot?.diffs ?? [],
            error: snapshot?.error,
          });
          activeKey = finalKey;
          if (selectedHost() === host && selectedPath() === project && !selectedCascade()) {
            selectCascade(returnedCascadeId);
          }
        }
        void loadHistory(host, epoch);
      }
      return true;
    } catch (error) {
      if (epochs.get(host) === epoch) setChats(activeKey, "error", String(error));
      return false;
    } finally {
      if (epochs.get(host) === epoch) setChats(activeKey, { pending: false, stopping: false, approvals: [] });
      if (chatKey() === activeKey) scroll();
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
      await invoke("cancel_chat", { host, project });
    } catch (error) {
      if (epochs.get(host) === epoch && chats[key]?.messages.length === messageCount && chats[key].pending) {
        setChats(key, { stopping: false, error: `${reviewText.chat.stopError}：${String(error)}` });
      }
    }
  }

  return (
    <div class="shell" style={{ "--rail-width": `${railWidth()}px` }}>
      <aside class="rail">
        <div class="brand">
          <OrbitMark />
          <strong>Antigravity</strong>
          <span class="studio-badge">{ui("studio")}</span>
        </div>
        <div class="rail-tools">
          <div class="rail-action-row">
            <button class="new-chat-btn" disabled={!ready()} onClick={() => startNewChat()}>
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
                          <span class={`kind-pill compact kind-${host.kind}`}>{hostKindLabel(host.kind)}</span>
                        </button>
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
                          <For
                            each={projectPaths(host.alias).filter(
                              (path) =>
                                matches(host.label) ||
                                matches(host.alias) ||
                                matches(path) ||
                                conversationsForProject(host.alias, path).length > 0,
                            )}
                          >
                            {(path) => {
                              const convs = () => conversationsForProject(host.alias, path);
                              const projectActive = () =>
                                view() === "workspace" &&
                                selectedHost() === host.alias &&
                                selectedPath() === path &&
                                !selectedCascade();
                              return (
                                <div class="project-block">
                                  <div class="project-row" classList={{ active: projectActive() }}>
                                    <button
                                      class="project"
                                      title={path}
                                      onClick={() => openInWorkspace(host.alias, path, "")}
                                    >
                                      <Folder size={15} />
                                      <span>{basename(path)}</span>
                                      <Show when={convs().length > 0}>
                                        <span class="conv-count">{convs().length}</span>
                                      </Show>
                                    </button>
                                    <Show when={hostOnline()}>
                                      <button
                                        class="icon project-new"
                                        title={t.sidebar.newChatInProject}
                                        aria-label={t.sidebar.newChatInProject}
                                        onClick={() => startNewChat(host.alias, path)}
                                      >
                                        <Plus size={13} />
                                      </button>
                                    </Show>
                                  </div>
                                  <Show when={convs().length > 0}>
                                    <div class="conv-list">
                                      <For each={convs()}>
                                        {(conv) => (
                                          <div
                                            class="conv-row"
                                            classList={{
                                              active:
                                                view() === "workspace" &&
                                                selectedHost() === host.alias &&
                                                selectedCascade() === conv.cascadeId,
                                              offline: !hostOnline(),
                                              "has-actions": hostOnline(),
                                            }}
                                            title={
                                              hostOnline()
                                                ? conv.title || t.sidebar.untitledConversation
                                                : `${conv.title || t.sidebar.untitledConversation}（离线缓存，点击后连接查看）`
                                            }
                                            onClick={() => void resumeConversation(host.alias, path, conv)}
                                            role="button"
                                            tabIndex={0}
                                            onKeyDown={(e) => {
                                              if (e.key === "Enter" || e.key === " ") {
                                                e.preventDefault();
                                                void resumeConversation(host.alias, path, conv);
                                              }
                                            }}
                                          >
                                            <Show when={conv.pinned}>
                                              <Pin size={10} class="conv-pin-badge" />
                                            </Show>
                                            <Show when={hostOnline() && conv.status === "running"}>
                                              <span class="status-dot connecting conv-dot" />
                                            </Show>
                                            <span class="conv-title">
                                              {conv.title || t.sidebar.untitledConversation}
                                            </span>
                                            <span class="conv-trailing">
                                              <span class="conv-time">
                                                {formatRelativeTime(conv.updatedAt ?? conv.createdAt)}
                                              </span>
                                              <Show when={hostOnline()}>
                                                <span class="conv-actions">
                                                  <button
                                                    type="button"
                                                    class="icon conv-action-btn"
                                                    classList={{ pinned: conv.pinned }}
                                                    title={conv.pinned ? "取消置顶" : "置顶会话"}
                                                    aria-label={conv.pinned ? "取消置顶" : "置顶会话"}
                                                    onClick={(e) => void togglePinConversation(e, host.alias, conv)}
                                                  >
                                                    <Pin size={11} />
                                                  </button>
                                                  <button
                                                    type="button"
                                                    class="icon conv-action-btn"
                                                    title="重命名会话"
                                                    aria-label="重命名会话"
                                                    onClick={(e) => openRenameConversation(e, host.alias, conv)}
                                                  >
                                                    <Pencil size={11} />
                                                  </button>
                                                  <button
                                                    type="button"
                                                    class="icon conv-delete"
                                                    title={t.sidebar.deleteConversation}
                                                    aria-label={t.sidebar.deleteConversation}
                                                    onClick={(e) => void deleteConversation(e, host.alias, conv)}
                                                  >
                                                    <Trash2 size={11} />
                                                  </button>
                                                </span>
                                              </Show>
                                            </span>
                                          </div>
                                        )}
                                      </For>
                                    </div>
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                          <Show when={unmapped().length > 0}>
                            <div class="project-block unmapped-block">
                              <div class="unmapped-head">
                                <History size={13} />
                                <span>{t.sidebar.otherConversations}</span>
                                <span class="conv-count">{unmapped().length}</span>
                              </div>
                              <div class="conv-list">
                                <For each={unmapped()}>
                                  {(conv) => (
                                    <div
                                      class="conv-row"
                                      classList={{
                                        active:
                                          view() === "workspace" &&
                                          selectedHost() === host.alias &&
                                          selectedCascade() === conv.cascadeId,
                                        offline: !hostOnline(),
                                        "has-actions": hostOnline(),
                                      }}
                                      title={
                                        hostOnline()
                                          ? conv.title || t.sidebar.untitledConversation
                                          : `${conv.title || t.sidebar.untitledConversation}（离线缓存，点击后连接查看）`
                                      }
                                      onClick={() =>
                                        void resumeConversation(host.alias, conv.workspacePaths[0] ?? "", conv)
                                      }
                                      role="button"
                                      tabIndex={0}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter" || e.key === " ") {
                                          e.preventDefault();
                                          void resumeConversation(host.alias, conv.workspacePaths[0] ?? "", conv);
                                        }
                                      }}
                                    >
                                      <Show when={conv.pinned}>
                                        <Pin size={10} class="conv-pin-badge" />
                                      </Show>
                                      <Show when={hostOnline() && conv.status === "running"}>
                                        <span class="status-dot connecting conv-dot" />
                                      </Show>
                                      <span class="conv-title">
                                        {conv.title || t.sidebar.untitledConversation}
                                      </span>
                                      <span class="conv-trailing">
                                        <span class="conv-time">
                                          {formatRelativeTime(conv.updatedAt ?? conv.createdAt)}
                                        </span>
                                        <Show when={hostOnline()}>
                                          <span class="conv-actions">
                                            <button
                                              type="button"
                                              class="icon conv-action-btn"
                                              classList={{ pinned: conv.pinned }}
                                              title={conv.pinned ? "取消置顶" : "置顶会话"}
                                              aria-label={conv.pinned ? "取消置顶" : "置顶会话"}
                                              onClick={(e) => void togglePinConversation(e, host.alias, conv)}
                                            >
                                              <Pin size={11} />
                                            </button>
                                            <button
                                              type="button"
                                              class="icon conv-action-btn"
                                              title="重命名会话"
                                              aria-label="重命名会话"
                                              onClick={(e) => openRenameConversation(e, host.alias, conv)}
                                            >
                                              <Pencil size={11} />
                                            </button>
                                            <button
                                              type="button"
                                              class="icon conv-delete"
                                              title={t.sidebar.deleteConversation}
                                              aria-label={t.sidebar.deleteConversation}
                                              onClick={(e) => void deleteConversation(e, host.alias, conv)}
                                            >
                                              <Trash2 size={11} />
                                            </button>
                                          </span>
                                        </Show>
                                      </span>
                                    </div>
                                  )}
                                </For>
                              </div>
                            </div>
                          </Show>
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
      </aside>
      <div class="rail-handle">
        <ResizeHandle
          direction="horizontal"
          onResize={resizeRail}
          onReset={resetRail}
          ariaLabel={t.sidebar.resizeRail}
        />
      </div>

      <Show
        when={view() === "workspace"}
        fallback={
          <SettingsView
            hosts={hosts()}
            settings={settings()}
            sessions={sessions}
            initialLsHost={settingsLsTarget()}
            onBack={() => setView("workspace")}
            onOpenWorkspace={(alias) => openInWorkspace(alias, projectPaths(alias)[0] ?? "")}
            onConnect={(alias, opts) => connect(alias, opts)}
            onDisconnect={(alias) => disconnect(alias)}
            onStopConflict={(alias, conflict) => stopOfficialConflictAndConnect(alias, conflict)}
            onSetHostMode={(alias, mode, connectNow) => setHostDataDirMode(alias, mode, connectNow)}
            stoppingConflictHost={stoppingConflictHost()}
            onRefreshHosts={refresh}
            onAddSshHost={openAddSshModal}
            onEditSshHost={openEditSshModal}
            onDeletedHost={async (alias) => {
              finishDisconnect(alias);
              await refresh();
            }}
            onSettingsSaved={(saved) => setSettings(saved)}
            runWithHostKeyRetry={runWithHostKeyRetry}
          />
        }
      >
        <div class="workspace-shell">
          <header class="topbar">
            <div class="breadcrumbs">
              <span>{current()?.label ?? t.topbar.workspace}</span>
              <Show when={selectedPath()}>
                <span class="slash">/</span>
                <strong>{basename(selectedPath())}</strong>
              </Show>
            </div>
            <div class="mode-switcher" role="group" aria-label={t.topbar.modeSwitchLabel}>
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
                        ? "隔离数据目录（antigravity-desktop）"
                        : session().dataDirMode === "shared"
                          ? "共享官方数据目录（antigravity）"
                          : "",
                    ]
                      .filter(Boolean)
                      .join(" / ") || undefined
                  }
                >
                  <span class={"status-dot " + session().phase} />
                  <span>{t.phase[session().phase]}</span>
                  <Show when={session().phase === "online" && session().dataDirMode === "isolated"}>
                    <span class="mode-tag isolated">隔离</span>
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
              <ThemeToggle variant="icon" />
              <Show when={workspaceMode() === "agent"}>
                <span class="topbar-divider" aria-hidden="true" />
                <button
                  class="icon inspector-toggle"
                  classList={{ active: inspector() }}
                  title={inspector() ? ui("hideDetails") : ui("showDetails")}
                  aria-label={inspector() ? ui("hideDetails") : ui("showDetails")}
                  aria-expanded={inspector()}
                  onClick={() => setInspector(!inspector())}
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
                    安全断开当前客户端
                  </button>
                  <button
                    type="button"
                    class="icon"
                    title="忽略本次提醒"
                    aria-label="忽略本次提醒"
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
            class="workspace"
            classList={{
              "mode-agent": workspaceMode() === "agent",
              "mode-ide": workspaceMode() === "ide",
              "inspector-hidden": !panelOpen(),
              "files-active": panelOpen() && tab() === "Files",
            }}
            style={{
              "--inspector-width": `${inspectorWidth()}px`,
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
                  when={session().phase === "online" && (selectedPath() || selectedCascade())}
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
                      <div class="empty">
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
                        <SwitchPhase
                          phase={session().phase}
                          kind={current()?.kind}
                          connect={() => connect(selectedHost())}
                          add={() => showAdd(selectedHost())}
                          open={() => login("open_login")}
                          submit={() => login("submit_login")}
                          manageLs={() => openSettings(selectedHost())}
                          callback={callback()}
                          setCallback={setCallback}
                        />
                        <Show when={session().conflict}>
                          {(conflict) => (
                            <div class="conflict-card" role="alert">
                              <div class="conflict-card-head">
                                <AlertTriangle size={16} />
                                <strong>
                                  检测到官方 Antigravity 正在运行（{conflict().process}
                                  {conflict().pid ? ` / PID ${conflict().pid}` : ""}）
                                </strong>
                              </div>
                              <p>{conflict().reason}</p>
                              <Show when={conflict().commandPreview}>
                                {(cmd) => (
                                  <code class="conflict-cmd" title={cmd()}>
                                    {cmd()}
                                  </code>
                                )}
                              </Show>
                              <div class="conflict-card-actions">
                                <button
                                  type="button"
                                  class="primary compact"
                                  disabled={stoppingConflictHost() === selectedHost()}
                                  onClick={() => void connect(selectedHost())}
                                >
                                  已关闭官方，重试共享连接
                                </button>
                                <Show when={conflict().canStopProcess && conflict().pid}>
                                  <button
                                    type="button"
                                    class="secondary compact"
                                    disabled={stoppingConflictHost() === selectedHost()}
                                    onClick={() => void stopOfficialConflictAndConnect(selectedHost(), conflict())}
                                  >
                                    {stoppingConflictHost() === selectedHost()
                                      ? "正在停止后台 LS…"
                                      : `停止后台 LS (PID ${conflict().pid}) 并连接`}
                                  </button>
                                </Show>
                                <button
                                  type="button"
                                  class="secondary compact"
                                  disabled={stoppingConflictHost() === selectedHost()}
                                  onClick={() => void setHostDataDirMode(selectedHost(), "isolated", true)}
                                >
                                  将该客户端长期设为隔离模式
                                </button>
                                <button
                                  type="button"
                                  class="secondary compact"
                                  disabled={stoppingConflictHost() === selectedHost()}
                                  onClick={() => void connect(selectedHost(), { isolated: true })}
                                >
                                  仅本次临时隔离
                                </button>
                              </div>
                            </div>
                          )}
                        </Show>
                        <Show when={session().error}>
                          <div class="notice error">{session().error}</div>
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
                        <div class="chat-header-actions">
                          <button
                            class="icon"
                            title={t.sidebar.refreshHistory}
                            aria-label={t.sidebar.refreshHistory}
                            onClick={() => void loadHistory(selectedHost(), epochs.get(selectedHost()), true)}
                          >
                            <RefreshCw size={13} classList={{ spin: !!hostHistory(selectedHost()).loading }} />
                          </button>
                          <Show when={isConfiguredProject()}>
                            <button
                              class="icon"
                              title={t.sidebar.newChat}
                              aria-label={t.sidebar.newChat}
                              onClick={() => startNewChat()}
                            >
                              <Plus size={15} />
                            </button>
                          </Show>
                        </div>
                      </div>
                      <Show when={selectedCascade() && selectedPath() && !isConfiguredProject()}>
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
                      <div class="conversation-stage">
                        <div class="conversation" ref={setMessageListEl}>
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
                              when={chat()?.messages.length}
                              fallback={
                                <div class="chat-empty">
                                  <OrbitMark />
                                  <h2>{t.chat.emptyTitle}</h2>
                                  <p>
                                    {t.chat.emptyDescriptionPrefix}
                                    <strong>{basename(selectedPath())}</strong>
                                    {t.chat.emptyDescriptionSuffix}
                                  </p>
                                  <div class="prompts">
                                    <For each={t.chat.starterPromptCards}>
                                      {(card) => (
                                        <button
                                          type="button"
                                          class="prompt-card"
                                          onClick={() => {
                                            setDrafts(chatKey(), card.prompt);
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
                                </div>
                              }
                            >
                              <For each={chat()?.messages}>
                                {(message, index) => (
                                  <Show
                                    when={
                                      message.text ||
                                      message.cancelled ||
                                      (message.activities?.length ?? 0) > 0 ||
                                      (chat()?.pending && index() === (chat()?.messages.length ?? 0) - 1)
                                    }
                                  >
                                    <Show
                                      when={message.role !== "error"}
                                      fallback={
                                        <div class="notice error" data-msg-index={index()}>
                                          {message.text}
                                        </div>
                                      }
                                    >
                                      <Show
                                        when={message.role === "assistant"}
                                        fallback={
                                          <article class="message you" data-msg-index={index()}>
                                            <div class="message-user-wrap">
                                              <Show when={message.text}>
                                                <div class="message-user-actions">
                                                  <MessageCopyButton text={message.text} />
                                                </div>
                                              </Show>
                                              <div class="message-body">
                                                <p class="user-text">{message.text}</p>
                                              </div>
                                            </div>
                                          </article>
                                        }
                                      >
                                        <article class="message assistant" data-msg-index={index()}>
                                          <div class="avatar assistant">
                                            <OrbitMark />
                                          </div>
                                          <div class="message-body">
                                            <div class="message-head">
                                              <strong>{t.chat.roleAssistant}</strong>
                                              <Show when={message.cancelled}>
                                                <span class="cancelled-badge">{reviewText.chat.cancelled}</span>
                                              </Show>
                                              <Show when={message.text}>
                                                <div class="message-head-actions">
                                                  <MessageCopyButton text={extractNextButtons(message.text).body} />
                                                </div>
                                              </Show>
                                            </div>
                                              <Show when={message.activities && message.activities.length > 0}>
                                                <AssistantActivityTrace
                                                  activities={message.activities!}
                                                  toolCount={message.toolCount ?? 0}
                                                />
                                              </Show>
                                              <Show
                                                when={message.text}
                                                fallback={
                                                  <Show
                                                    when={!message.cancelled && !(message.activities?.length ?? 0)}
                                                  >
                                                    <ThinkingDots label={t.chat.thinking} />
                                                  </Show>
                                                }
                                              >
                                                <MarkdownMessage
                                                  text={message.text}
                                                  streaming={Boolean(
                                                    chat()?.pending && index() === (chat()?.messages.length ?? 0) - 1,
                                                  )}
                                                  showSuggestions={
                                                    !chat()?.pending && index() === (chat()?.messages.length ?? 0) - 1
                                                  }
                                                  onSelectSuggestion={(suggestion) => {
                                                    if (ready() && !chat()?.pending) {
                                                      void send(suggestion);
                                                    } else {
                                                      setDrafts(chatKey(), suggestion);
                                                      queueMicrotask(() => composerInputRef?.focus());
                                                    }
                                                  }}
                                                  onOpenFile={(filePath) => {
                                                    if (isConfiguredProject()) {
                                                      selectPanel("Files");
                                                    }
                                                    void navigator.clipboard?.writeText(filePath).catch(() => {});
                                                  }}
                                                />
                                              </Show>
                                          </div>
                                        </article>
                                      </Show>
                                    </Show>
                                  </Show>
                                )}
                              </For>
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
                                  />
                                )}
                              </Show>
                            )}
                          </For>
                          <Show when={chat()?.error || session().error}>
                            <div class="notice error">{chat()?.error ?? session().error}</div>
                          </Show>
                        </div>
                        <ChatMinimap
                          items={minimapItems()}
                          scrollContainer={messageListEl}
                          onJump={jumpToMessage}
                        />
                      </div>
                      <div class="compose-wrap">
                        <ChatComposer
                          value={drafts[chatKey()] ?? ""}
                          onInput={(val) => setDrafts(chatKey(), val)}
                          onSend={() => void send()}
                          onStop={() => void stopChat()}
                          disabled={!canChat()}
                          canSend={ready() && !!drafts[chatKey()]?.trim()}
                          pending={!!chat()?.pending}
                          stopping={!!chat()?.stopping}
                          models={session().models ?? []}
                          selectedModel={session().model ?? ""}
                          onSelectModel={(id) => setSessions(hostKey(selectedHost()), "model", id)}
                          placeholder={t.chat.inputPlaceholder}
                          inputAriaLabel={t.chat.inputAriaLabel}
                          modelAriaLabel={t.chat.modelAriaLabel}
                          loadingModelsLabel={t.chat.loadingModels}
                          sendLabel={t.chat.sendMessage}
                          stopLabel={reviewText.chat.stop}
                          stoppingLabel={reviewText.chat.stopping}
                          connectionModeLabel={t.chat.connectionMode(current()?.kind)}
                          hostLabel={current()?.label}
                          enterHintLabel={t.chat.enterToSend}
                          resumedBadge={selectedCascade() ? t.chat.resumedBadge : undefined}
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
            <Show when={panelOpen()}>
              <div class="workspace-handle">
                <ResizeHandle
                  direction="horizontal"
                  onResize={resizeWorkspaceSplit}
                  onReset={resetWorkspaceSplit}
                  ariaLabel={t.sidebar.resizeSplit}
                />
              </div>
            </Show>
            <aside class="inspector" hidden={!panelOpen()} aria-label={ui("panel")}>
              <nav class="panel-tabs" aria-label={ui("workspaceViews")}>
                <For
                  each={[
                    { name: "Files" as const, icon: Folder },
                    { name: "Changes" as const, icon: GitCompareArrows },
                    { name: "Terminal" as const, icon: Terminal },
                    { name: "Swarm" as const, icon: LayoutGrid },
                    { name: "Usage" as const, icon: Sparkles },
                  ]}
                >
                  {(item) => (
                    <button
                      classList={{ selected: tab() === item.name }}
                      aria-current={tab() === item.name ? "page" : undefined}
                      onClick={() => selectPanel(item.name)}
                    >
                      <item.icon size={13} />
                      {ui(item.name)}
                      <Show when={item.name === "Changes" && chat()?.diffs?.length}>
                        <span class="count">{chat()?.diffs?.length}</span>
                      </Show>
                      <Show when={item.name === "Terminal" && terminalCount() > 0}>
                        <span class="count">{terminalCount()}</span>
                      </Show>
                    </button>
                  )}
                </For>
                <Show when={workspaceMode() === "agent"}>
                  <button
                    class="icon panel-close"
                    title={ui("hideDetails")}
                    aria-label={ui("hideDetails")}
                    onClick={() => setInspector(false)}
                  >
                    <X size={14} />
                  </button>
                </Show>
              </nav>
              <For each={workbenches()}>
                {(item) => (
                  <ProjectFiles
                    host={item.host}
                    project={item.project}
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
                  />
                )}
              </For>
              <Show
                when={panelOpen() && tab() === "Swarm" && session().phase === "online" && isConfiguredProject() && chatKey()}
                keyed
              >
                <SwarmBoard
                  host={selectedHost()}
                  project={selectedPath()}
                  ready={ready()}
                  busy={!!chat()?.pending}
                  embedded={true}
                  onLaunch={(prompt) => send(`/swarm ${prompt}`)}
                  onClose={() => setInspector(false)}
                />
              </Show>

              <Show
                when={
                  panelOpen() && tab() === "Changes" && session().phase === "online" && isConfiguredProject() && chatKey()
                }
                keyed
              >
                {(key) => {
                  const [host, project] = JSON.parse(key) as [string, string, string];
                  const epoch = epochs.get(host);
                  return (
                    <DiffReview
                      host={host}
                      project={project}
                      items={chats[key]?.diffs ?? []}
                      embedded={true}
                      onItems={(items) => {
                        if (epochs.get(host) === epoch) {
                          setChats(key, (previous) => ({ ...previous, messages: previous?.messages ?? [], diffs: items }));
                        }
                      }}
                      onClose={() => setInspector(false)}
                    />
                  );
                }}
              </Show>
              <TerminalPanel
                visible={panelOpen() && tab() === "Terminal"}
                host={selectedHost()}
                hostLabel={current()?.label}
                hostKind={current()?.kind}
                cwd={selectedPath()}
                onCountChange={setTerminalCount}
                onHostKeyPrompt={promptHostKeyTrust}
              />
              <Show when={panelOpen() && tab() === "Usage"}>
                <UsagePanel
                  visible={panelOpen() && tab() === "Usage"}
                  host={selectedHost()}
                  hostLabel={current()?.label}
                  online={session().phase === "online"}
                  onConnect={() => {
                    if (selectedHost()) void connect(selectedHost());
                  }}
                />
              </Show>
              <Show
                when={
                  (tab() === "Files" && !isConfiguredProject()) ||
                  ((tab() === "Swarm" || tab() === "Changes") &&
                    (!isConfiguredProject() || session().phase !== "online"))
                }
              >
                <div class="feature-placeholder">
                  <div class="emblem">
                    {tab() === "Files" ? (
                      <Folder size={25} />
                    ) : tab() === "Swarm" ? (
                      <LayoutGrid size={25} />
                    ) : tab() === "Changes" ? (
                      <GitCompareArrows size={25} />
                    ) : (
                      <Sparkles size={25} />
                    )}
                  </div>
                  <h1>
                    {ui(
                      tab() === "Files"
                        ? "filesTitle"
                        : tab() === "Swarm"
                          ? "swarmTitle"
                          : tab() === "Changes"
                            ? "changesTitle"
                            : "usageTitle",
                    )}
                  </h1>
                  <p>{tab() === "Usage" ? ui("usageDescription") : ui("selectProject")}</p>
                  <Show when={tab() === "Usage"}>
                    <span class="not-connected">
                      <span class="status-dot offline" />
                      {ui("notConnected")}
                    </span>
                  </Show>
                </div>
              </Show>
            </aside>
          </div>
        </div>
      </Show>

      {/* Add Project Dialog */}
      <Show when={adding()}>
        <dialog
          class="dialog"
          ref={(element) => queueMicrotask(() => element.showModal())}
          aria-labelledby="add-title"
          onClose={closeAdd}
          onCancel={(event) => {
            event.preventDefault();
            closeAdd();
          }}
          onClick={(event) => {
            if (!addingBusy() && isDialogBackdropClick(event)) {
              closeAdd();
            }
          }}
        >
          <form onSubmit={addProject}>
            <div class="dialog-top">
              <div class="emblem">
                <FolderPlus size={22} />
              </div>
              <button
                class="icon"
                type="button"
                title={t.dialog.close}
                aria-label={t.dialog.close}
                onClick={closeAdd}
              >
                <X size={18} />
              </button>
            </div>
            <h2 id="add-title">{t.dialog.addProjectTitle}</h2>
            <p>{t.dialog.addProjectDesc(addingHost()?.label ?? adding(), addingHost()?.kind)}</p>
            <label for="project-path">{t.dialog.projectPathLabel}</label>
            <input
              id="project-path"
              autofocus
              placeholder={t.dialog.projectPathPlaceholder(addingHost()?.kind)}
              value={newPath()}
              onInput={(event) => setNewPath(event.currentTarget.value)}
            />
            <Show when={projectError()}>
              <div class="notice error">{projectError()}</div>
            </Show>
            <div class="dialog-buttons">
              <button type="button" class="secondary" onClick={closeAdd}>
                {t.dialog.cancel}
              </button>
              <button class="primary" disabled={addingBusy() || !newPath().trim()}>
                {t.dialog.addFolder}
              </button>
            </div>
          </form>
        </dialog>
      </Show>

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

      {/* Rename Conversation Dialog */}
      <Show when={renaming()}>
        <dialog
          class="dialog"
          ref={(element) => queueMicrotask(() => element.showModal())}
          aria-labelledby="rename-conv-title"
          onClose={closeRenameConversation}
          onCancel={(event) => {
            event.preventDefault();
            closeRenameConversation();
          }}
          onClick={(event) => {
            if (!renameBusy() && isDialogBackdropClick(event)) {
              closeRenameConversation();
            }
          }}
        >
          <form onSubmit={submitRenameConversation}>
            <div class="dialog-top">
              <div class="emblem">
                <Pencil size={20} />
              </div>
              <button
                class="icon"
                type="button"
                title={t.dialog.close}
                aria-label={t.dialog.close}
                onClick={closeRenameConversation}
              >
                <X size={18} />
              </button>
            </div>
            <h1 id="rename-conv-title">重命名会话</h1>
            <p>修改后将同步更新语言服务器和本地历史记录缓存。</p>
            <label for="rename-conv-input">新标题</label>
            <input
              id="rename-conv-input"
              autofocus
              maxLength={200}
              placeholder="输入会话标题…"
              value={renameDraft()}
              onInput={(e) => setRenameDraft(e.currentTarget.value)}
            />
            <Show when={renameError()}>
              <div class="notice error">{renameError()}</div>
            </Show>
            <div class="dialog-buttons">
              <button type="button" class="secondary" disabled={renameBusy()} onClick={closeRenameConversation}>
                取消
              </button>
              <button type="submit" class="primary" disabled={renameBusy() || !renameDraft().trim()}>
                {renameBusy() ? "保存中…" : "保存"}
              </button>
            </div>
          </form>
        </dialog>
      </Show>

      {/* Global Confirm Dialog Host */}
      <ConfirmDialogHost />
    </div>
  );
}

function AssistantActivityTrace(props: { activities: HistoryActivityItem[]; toolCount: number }) {
  const [open, setOpen] = createSignal(false);
  const summary = () => {
    const commentaryCount = props.activities.filter((a) => a.kind === "commentary").length;
    if (props.toolCount > 0 && commentaryCount > 0) {
      return `已执行 ${props.toolCount} 次操作，含 ${commentaryCount} 条过程播报`;
    }
    if (props.toolCount > 0) {
      return `已执行 ${props.toolCount} 步工具操作`;
    }
    return `查看 ${props.activities.length} 条过程记录`;
  };

  return (
    <div class="activity-trace">
      <button
        type="button"
        class="activity-toggle"
        classList={{ open: open() }}
        aria-expanded={open()}
        onClick={() => setOpen((v) => !v)}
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
        <button class="primary" onClick={props.add}>
          <FolderPlus size={16} /> {t.sidebar.addProjectFolder}
        </button>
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

initTheme();
render(() => <App />, document.getElementById("root")!);
