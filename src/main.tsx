import { Channel, invoke } from "@tauri-apps/api/core";
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Folder,
  FolderPlus,
  GitCompareArrows,
  History,
  LayoutGrid,
  Search,
  PanelRightClose,
  PanelRightOpen,
  MessageSquare,
  Plus,
  RefreshCw,
  Server,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Unplug,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import { ApprovalCard, approvalKey, type PendingApproval } from "./components/ApprovalCard";
import { AppUpdater } from "./components/AppUpdater";
import { DiffReview, type FileDiffItem } from "./components/DiffReview";
import { TerminalPanel } from "./components/TerminalPanel";
import { t as reviewText, ui, locale } from "./i18n";
import ProjectFiles from "./project-files";
import { SwarmBoard } from "./SwarmBoard";
import { editorText, formatRelativeTime, messages as t, serverUpdate } from "./locales/zh-CN";
import "./style.css";

type Host = { alias: string; hostname: string; user: string; port: number };
type Phase = "offline" | "connecting" | "starting" | "signIn" | "authorizing" | "online";
type HostReadiness = {
  phase: Phase;
  filesReady: boolean;
  languageServerVersion: string;
  languageServerUpdate: string | null;
};
type Model = { id: string; label: string };
type Message = { role: "you" | "assistant" | "error"; text: string; cancelled?: boolean };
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
type ConversationSummary = {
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
};
type LoadedConversation = {
  cascadeId: string;
  status: string;
  stepCount: number;
  messages: Message[];
};
type ChatEvent =
  | { type: "started"; cascadeId: string }
  | { type: "reply"; text: string }
  | { type: "approvals"; items: PendingApproval[] }
  | { type: "diffs"; items: FileDiffItem[] }
  | { type: "cancelled" };

const NEW_CHAT_KEY = "__new__";
const basename = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
const normalizePath = (path: string) => {
  const trimmed = path.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
};
const makeChatKey = (host: string, path: string, cascadeId: string) =>
  JSON.stringify([host, path, cascadeId || NEW_CHAT_KEY]);

// Encode SSH aliases so inherited and reserved Solid store keys remain usable.
const hostKey = (alias: string) => JSON.stringify(alias);

function OrbitMark() {
  return <svg class="orbit-mark" viewBox="0 0 32 32" fill="none" aria-hidden="true"><ellipse cx="16" cy="16" rx="8" ry="16" transform="rotate(43 16 16)" /><ellipse cx="16" cy="16" rx="8" ry="16" transform="rotate(43 16 16) translate(0 -5)" /></svg>;
}

function App() {
  document.documentElement.lang = locale;
  document.title = ui("appTitle");
  const [hosts, setHosts] = createSignal<Host[]>([]);
  const [projects, setProjects] = createSignal<Record<string, string[]>>({});
  const [selectedHost, selectHost] = createSignal("");
  const [selectedPath, selectPath] = createSignal("");
  const [selectedCascade, selectCascade] = createSignal("");
  const [collapsed, setCollapsed] = createStore<Record<string, boolean>>({});
  const [sessions, setSessions] = createStore<
    Record<string, Partial<HostReadiness> & { phase: Phase; models?: Model[]; model?: string; error?: string; upgrading?: boolean }>
  >({});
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
  const filesVisible = () => inspector() && tab() === "Files";
  const [query, setQuery] = createSignal("");
  const [tab, setTab] = createSignal<"Files" | "Changes" | "Terminal" | "Swarm" | "Usage">("Changes");
  const [inspector, setInspector] = createSignal(window.innerWidth >= 1050);
  const [terminalCount, setTerminalCount] = createSignal(0);
  let dialogTrigger: HTMLElement | undefined;
  let openProjectButton: HTMLButtonElement | undefined;
  let messageList: HTMLDivElement | undefined;
  let loadSeq = 0;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const epochs = new Map<string, number>();

  const projectPaths = (alias: string): string[] => Object.hasOwn(projects(), alias) ? projects()[alias] : [];
  const matches = (value: string) => value.toLowerCase().includes(query().trim().toLowerCase());
  const current = createMemo(() => hosts().find((host) => host.alias === selectedHost()));
  const session = () => sessions[hostKey(selectedHost())] ?? { phase: "offline" as Phase };
  const hostHistory = (host: string) => history[hostKey(host)] ?? { items: [] };
  const visibleHosts = createMemo(() => hosts().filter((host) =>
    matches(host.alias) || projectPaths(host.alias).some(matches) ||
    hostHistory(host.alias).items.some((conv) => matches(conv.title))));
  createEffect(() => {
    if (!inspector() || tab() !== "Files" || !isConfiguredProject()) return;
    const host = selectedHost(), project = selectedPath();
    setWorkbenches((items) => items.some((item) => item.host === host && item.project === project)
      ? items : [...items, { host, project }]);
  });
  const chatKey = () => makeChatKey(selectedHost(), selectedPath(), selectedCascade());
  const chat = () => chats[chatKey()];
  const isConfiguredProject = createMemo(() => {
    const host = selectedHost();
    const path = selectedPath();
    return !!path && (projectPaths(host)).includes(path);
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
  const ready = () => session().phase === "online" && !!session().model && isConfiguredProject();
  const canBrowse = () => isConfiguredProject() && (session().phase === "online" || !!session().filesReady);

  function selectPanel(name: "Files" | "Changes" | "Terminal" | "Swarm" | "Usage") {
    setTab(name);
    setInspector(true);
  }

  function conversationsForProject(host: string, projectPath: string): ConversationSummary[] {
    const target = normalizePath(projectPath);
    return hostHistory(host).items.filter(
      (item) => !item.archived && item.workspacePaths.some((p) => normalizePath(p) === target) &&
        (matches(host) || matches(projectPath) || matches(item.title)),
    );
  }

  function unmappedConversations(host: string): ConversationSummary[] {
    const configured = new Set((projectPaths(host)).map(normalizePath));
    return hostHistory(host).items.filter(
      (item) => !item.archived && !item.workspacePaths.some((p) => configured.has(normalizePath(p))),
    );
  }
  async function refresh() {
    setImportError("");
    try {
      const result = await invoke<{ hosts: Host[]; projects: Record<string, string[]>; invalidated: string[] }>(
        "sidebar",
      );
      for (const alias of result.invalidated) {
        finishDisconnect(alias);
        if (selectedHost() === alias) setCallback("");
      }
      setHosts(result.hosts);
      setProjects(result.projects);
      if (!result.hosts.some((host) => host.alias === selectedHost())) {
        const alias = result.hosts[0]?.alias ?? "";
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
    void refresh();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === "`") {
        event.preventDefault();
        if (inspector() && tab() === "Terminal") {
          setInspector(false);
        } else {
          setTab("Terminal");
          setInspector(true);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });
  onCleanup(() => timers.forEach(clearTimeout));

  function open(alias: string, path = "", cascadeId = "") {
    selectHost(alias);
    selectPath(path);
    selectCascade(cascadeId);
    setCallback("");
  }

  function startNewChat(host = selectedHost(), path = selectedPath()) {
    if (!host || !path) return;
    open(host, path, "");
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
    epochs.set(host, (epochs.get(host) ?? 0) + 1);
    setSessions(hostKey(host), { phase: "offline", filesReady: false, models: undefined, model: undefined, error: undefined, languageServerVersion: undefined, languageServerUpdate: null, upgrading: false });
    setHistory(hostKey(host), { items: [], loading: false, error: undefined });
    if (selectedHost() === host) {
      selectCascade("");
    }
    for (const key of Object.keys(chats)) {
      if (key.startsWith(`["${host}",`)) {
        setChats(key, { messages: [], loading: false, pending: false, stopping: false, error: undefined, approvals: [], diffs: [] });
      }
    }
  }

  async function loadHistory(host: string, epoch = epochs.get(host)) {
    if (epochs.get(host) !== epoch) return;
    setHistory(hostKey(host), { items: hostHistory(host).items, loading: true, error: undefined });
    try {
      const items = await invoke<ConversationSummary[]>("list_conversations", { host });
      if (epochs.get(host) === epoch) {
        setHistory(hostKey(host), { items, loading: false, error: undefined });
      }
    } catch (error) {
      if (epochs.get(host) === epoch) {
        setHistory(hostKey(host), { items: hostHistory(host).items, loading: false, error: String(error) });
      }
    }
  }

  async function resumeConversation(host: string, projectPath: string, conv: ConversationSummary) {
    const resolvedPath = projectPath || conv.workspacePaths[0] || "";
    open(host, resolvedPath, conv.cascadeId);
    const key = makeChatKey(host, resolvedPath, conv.cascadeId);
    const epoch = epochs.get(host);
    const seq = ++loadSeq;
    setChats(key, {
      cascadeId: conv.cascadeId,
      messages: chats[key]?.messages ?? [],
      loading: true,
      pending: chats[key]?.pending ?? false,
      error: undefined,
    });
    try {
      const loaded = await invoke<LoadedConversation>("load_conversation", {
        host,
        cascadeId: conv.cascadeId,
        project: resolvedPath || null,
      });
      if (epochs.get(host) !== epoch || seq !== loadSeq) return;
      setChats(key, {
        cascadeId: loaded.cascadeId,
        messages: loaded.messages,
        loading: false,
        pending: chats[key]?.pending ?? false,
        error: undefined,
      });
      scroll();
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

  async function deleteConversation(event: MouseEvent, host: string, conv: ConversationSummary) {
    event.stopPropagation();
    const label = conv.title || t.sidebar.untitledConversation;
    if (!window.confirm(t.sidebar.confirmDeleteConversation(label))) return;
    const epoch = epochs.get(host);
    try {
      await invoke("delete_conversation", { host, cascadeId: conv.cascadeId });
      if (epochs.get(host) !== epoch) return;
      setHistory(hostKey(host),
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
          setSessions(hostKey(host), { models, model: models[0]?.id, error: undefined });
          void loadHistory(host, epoch);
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

  async function connect(host: string) {
    clearPoll(host);
    const epoch = (epochs.get(host) ?? 0) + 1;
    epochs.set(host, epoch);
    setSessions(hostKey(host), { phase: "connecting", filesReady: false, error: undefined, models: undefined, model: undefined, languageServerVersion: undefined, languageServerUpdate: null });
    try {
      await invoke("connect", { host });
      if (epochs.get(host) === epoch) await poll(host, epoch);
    } catch (error) {
      if (epochs.get(host) === epoch) setSessions(hostKey(host), { phase: "offline", error: String(error) });
    }
  }

  async function upgradeLanguageServer(host: string) {
    const key = hostKey(host);
    const current = sessions[key]?.languageServerVersion;
    const next = sessions[key]?.languageServerUpdate;
    if (!current || !next || sessions[key].upgrading || !window.confirm(serverUpdate.confirm(host, current, next))) return;
    clearPoll(host);
    const epoch = (epochs.get(host) ?? 0) + 1;
    epochs.set(host, epoch);
    setSessions(key, { phase: "connecting", filesReady: false, upgrading: true, error: undefined });
    try {
      await invoke("upgrade_language_server", { host });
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
      open(host, path, selectedCascade());
      closeAdd();
    } catch (error) {
      setProjectError(String(error));
    } finally {
      setAddingBusy(false);
    }
  }

  function scroll() {
    requestAnimationFrame(() => messageList?.scrollTo({ top: messageList.scrollHeight }));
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
    scroll();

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
          setChats(activeKey, { messages: [], loading: false, pending: false, stopping: false, approvals: [], diffs: [], error: undefined });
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
    <div class="shell">
      <aside class="rail">
        <div class="brand"><OrbitMark /><strong>Antigravity</strong><span class="studio-badge">{ui("studio")}</span></div>
        <div class="rail-tools">
          <button class="new-chat-btn" disabled={!ready()} onClick={() => startNewChat()}><Plus size={15} />{t.sidebar.newChat}</button>
          <button ref={openProjectButton} class="open-project" disabled={!current()} onClick={() => showAdd(selectedHost())}><FolderPlus size={15} />{ui("openProject")}</button>
          <div class="search-box"><Search size={14} /><input aria-label={ui("searchLabel")} placeholder={ui("searchPlaceholder")} value={query()} onInput={(event) => setQuery(event.currentTarget.value)} /><Show when={query()}><button class="icon" aria-label={ui("clearSearch")} onClick={() => setQuery("")}><X size={13} /></button></Show></div>
        </div>
        <div class="rail-head">
          <span>{t.sidebar.sshHosts}</span>
          <button
            class="icon"
            title={t.sidebar.reloadSshConfig}
            aria-label={t.sidebar.reloadSshConfig}
            onClick={refresh}
          >
            <RefreshCw size={14} />
          </button>
        </div>
        <div class="host-list">
          <Show when={!importError()} fallback={<p class="rail-note">{importError()}</p>}>
            <Show
              when={hosts().length}
              fallback={
                <p class="rail-note">
                  {t.sidebar.noHostsHintPrefix}
                  <code>~/.ssh/config</code>
                  {t.sidebar.noHostsHintMiddle}
                  <code>Host</code>
                  {t.sidebar.noHostsHintSuffix}
                </p>
              }
            >
              <For each={visibleHosts()}>
                {(host) => {
                  const hostOnline = () => sessions[hostKey(host.alias)]?.phase === "online";
                  const unmapped = () => (hostOnline() ? unmappedConversations(host.alias).filter((conv) => matches(host.alias) || matches(conv.title) || conv.workspacePaths.some(matches)) : []);
                  return (
                    <div class="host-group">
                      <div class="host-row" classList={{ chosen: selectedHost() === host.alias && !selectedPath() }}>
                        <button
                          class="icon caret"
                          aria-label={ui(collapsed[hostKey(host.alias)] ? "expandHost" : "collapseHost", { host: host.alias })}
                          aria-expanded={!collapsed[hostKey(host.alias)]}
                          onClick={() => setCollapsed(hostKey(host.alias), !collapsed[hostKey(host.alias)])}
                        >
                          <Show when={collapsed[hostKey(host.alias)]} fallback={<ChevronDown size={13} />}>
                            <ChevronRight size={13} />
                          </Show>
                        </button>
                        <button class="host-name" onClick={() => open(host.alias)}>
                          <i class={sessions[hostKey(host.alias)]?.phase ?? "offline"} />
                          <span>{host.alias}</span>
                          <span class="ssh-pill">{t.sidebar.sshBadge}</span>
                        </button>
                        <button
                          class="icon"
                          title={t.sidebar.addProjectFolder}
                          aria-label={t.sidebar.addProjectTo(host.alias)}
                          onClick={() => showAdd(host.alias)}
                        >
                          <Plus size={15} />
                        </button>
                      </div>
                      <Show when={!collapsed[hostKey(host.alias)]}>
                        <div class="branches">
                          <For each={projectPaths(host.alias).filter((path) => matches(host.alias) || matches(path) || conversationsForProject(host.alias, path).length > 0)}>
                            {(path) => {
                              const convs = () => (hostOnline() ? conversationsForProject(host.alias, path) : []);
                              const projectActive = () =>
                                selectedHost() === host.alias && selectedPath() === path && !selectedCascade();
                              return (
                                <div class="project-block">
                                  <div class="project-row" classList={{ active: projectActive() }}>
                                    <button class="project" title={path} onClick={() => open(host.alias, path, "")}>
                                      <Folder size={15} />
                                      <span>{basename(path)}</span>
                                      <Show when={hostOnline() && convs().length > 0}>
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
                                  <Show when={hostOnline() && convs().length > 0}>
                                    <div class="conv-list">
                                      <For each={convs()}>
                                        {(conv) => (
                                          <div
                                            class="conv-row"
                                            classList={{
                                              active:
                                                selectedHost() === host.alias && selectedCascade() === conv.cascadeId,
                                            }}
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
                                            <Show when={conv.status === "running"}>
                                              <i class="connecting conv-dot" />
                                            </Show>
                                            <span
                                              class="conv-title"
                                              title={conv.title || t.sidebar.untitledConversation}
                                            >
                                              {conv.title || t.sidebar.untitledConversation}
                                            </span>
                                            <span class="conv-time">
                                              {formatRelativeTime(conv.updatedAt ?? conv.createdAt)}
                                            </span>
                                            <button
                                              class="icon conv-delete"
                                              title={t.sidebar.deleteConversation}
                                              aria-label={t.sidebar.deleteConversation}
                                              onClick={(e) => void deleteConversation(e, host.alias, conv)}
                                            >
                                              <Trash2 size={12} />
                                            </button>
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
                                        active: selectedHost() === host.alias && selectedCascade() === conv.cascadeId,
                                      }}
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
                                      <Show when={conv.status === "running"}>
                                        <i class="connecting conv-dot" />
                                      </Show>
                                      <span class="conv-title" title={conv.title || t.sidebar.untitledConversation}>
                                        {conv.title || t.sidebar.untitledConversation}
                                      </span>
                                      <span class="conv-time">
                                        {formatRelativeTime(conv.updatedAt ?? conv.createdAt)}
                                      </span>
                                      <button
                                        class="icon conv-delete"
                                        title={t.sidebar.deleteConversation}
                                        aria-label={t.sidebar.deleteConversation}
                                        onClick={(e) => void deleteConversation(e, host.alias, conv)}
                                      >
                                        <Trash2 size={12} />
                                      </button>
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
                          <Show when={!(projectPaths(host.alias).length)}>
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
        <Show when={hosts().length > 0 && !visibleHosts().length}><p class="rail-note">{ui("noProjects")}</p></Show>
        <div class="rail-foot">
          <Terminal size={14} />
          <span>~/.ssh/config</span>
          <AppUpdater />
          <span class="version">{t.brand.version}</span>
        </div>
      </aside>
      <div class="workspace" classList={{ "inspector-hidden": !inspector(), "files-active": inspector() && tab() === "Files" }}>
      <main>
        <header class="topbar">
          <div class="breadcrumbs"><span>{current()?.alias ?? t.topbar.workspace}</span><Show when={selectedPath()}><span class="slash">/</span><strong>{basename(selectedPath())}</strong></Show></div>
          <div class="topbar-actions">
            <Show when={session().upgrading} fallback={
              <Show when={session().languageServerUpdate}>
                {(version) => <button class="secondary" onClick={() => void upgradeLanguageServer(selectedHost())}>{serverUpdate.upgrade(version())}</button>}
              </Show>
            }><span role="status" class="connection">{serverUpdate.updating}</span></Show>
            <Show when={current()}><div class="connection" title={session().languageServerVersion ? serverUpdate.installed(session().languageServerVersion!) : undefined}><i class={session().phase} />{t.phase[session().phase]}<Show when={session().phase !== "offline" && session().phase !== "connecting"}><button class="icon" title={t.topbar.disconnectHost} aria-label={t.topbar.disconnectHost} onClick={() => disconnect(selectedHost())}><Unplug size={15} /></button></Show></div></Show><button class="icon inspector-toggle" title={inspector() ? ui("hideDetails") : ui("showDetails")} aria-label={inspector() ? ui("hideDetails") : ui("showDetails")} aria-expanded={inspector()} onClick={() => setInspector(!inspector())}>{inspector() ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}</button>
          </div>
        </header>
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
                  <Show when={session().phase === "online"} fallback={<Server size={28} />}>
                    <Folder size={28} />
                  </Show>
                </div>
                <div class="eyebrow">{t.empty.remoteWorkspace}</div>
                <h1>
                  {session().phase === "signIn" || session().phase === "authorizing"
                    ? t.empty.signInTitle
                    : session().phase === "online"
                      ? t.empty.chooseProjectTitle
                      : current()?.alias}
                </h1>
                <p class="endpoint">
                  {current()?.user}@{current()?.hostname}:{current()?.port}
                </p>
                <SwitchPhase
                  phase={session().phase}
                  connect={() => connect(selectedHost())}
                  add={() => showAdd(selectedHost())}
                  open={() => login("open_login")}
                  submit={() => login("submit_login")}
                  callback={callback()}
                  setCallback={setCallback}
                />
                <Show when={session().error}>
                  <div class="notice error">{session().error}</div>
                </Show>
              </div>
              </Show>
            }
          >
            <div class="project-content">
              <div class="project-chat">
                <div class="chat-header"><MessageSquare size={14} /><h1 title={activeTitle()}>{activeTitle()}</h1><div class="chat-header-actions"><button class="icon" title={t.sidebar.refreshHistory} aria-label={t.sidebar.refreshHistory} onClick={() => void loadHistory(selectedHost())}><RefreshCw size={13} classList={{ spin: !!hostHistory(selectedHost()).loading }} /></button><Show when={isConfiguredProject()}><button class="icon" title={t.sidebar.newChat} aria-label={t.sidebar.newChat} onClick={() => startNewChat()}><Plus size={15} /></button></Show></div></div>
                <Show when={selectedCascade() && selectedPath() && !isConfiguredProject()}>
                  <div class="unmapped-banner">
                    <span>{t.chat.readOnlyHint}</span>
                    <button class="secondary compact" onClick={() => showAdd(selectedHost(), selectedPath())}>
                      <FolderPlus size={14} />
                      {t.chat.addThisProject}
                    </button>
                  </div>
                </Show>
                <div class="conversation" ref={messageList}>
                  <Show
                    when={!chat()?.loading}
                    fallback={
                      <div class="chat-empty">
                        <div class="progress">
                          <i class="connecting" /> {t.chat.loadingConversation}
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
                            <For each={t.chat.starterPrompts}>
                              {(prompt) => (
                                <button onClick={() => setDrafts(chatKey(), prompt)}>
                                  <ArrowDownLeft size={14} />
                                  {prompt}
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
                            when={message.text || message.cancelled || (chat()?.pending && index() === (chat()?.messages.length ?? 0) - 1)}
                          >
                            <Show
                              when={message.role !== "error"}
                              fallback={<div class="notice error">{message.text}</div>}
                            >
                              <article class={"message " + message.role}>
                                <Show when={message.role === "assistant"}><div class="avatar assistant"><OrbitMark /></div></Show>
                                <div class="message-body">
                                  <strong>
                                    {message.role === "assistant" ? t.chat.roleAssistant : t.chat.roleYou}
                                  </strong>
                                  <Show when={message.cancelled}>
                                    <span class="cancelled-badge">{reviewText.chat.cancelled}</span>
                                  </Show>
                                  <Show when={message.text || !message.cancelled}>
                                    <p>{message.text || t.chat.thinking}</p>
                                  </Show>
                                </div>
                              </article>
                            </Show>
                          </Show>
                        )}
                      </For>
                    </Show>
                  </Show>
                  <For each={chat()?.approvals?.map(approvalKey)}>
                    {(key) => (
                      <Show when={chat()?.approvals?.find((item) => approvalKey(item) === key)}>
                        {(approval) => <ApprovalCard approval={approval()} host={selectedHost()} project={selectedPath()} />}
                      </Show>
                    )}
                  </For>
                  <Show when={chat()?.error || session().error}>
                    <div class="notice error">{chat()?.error ?? session().error}</div>
                  </Show>
                </div>
                <div class="compose-wrap">
                  <form
                    class="composer"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void send();
                    }}
                  >
                    <textarea
                      aria-label={t.chat.inputAriaLabel}
                      placeholder={t.chat.inputPlaceholder}
                      disabled={!isConfiguredProject()}
                      value={drafts[chatKey()] ?? ""}
                      onInput={(event) => setDrafts(chatKey(), event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                          event.preventDefault();
                          void send();
                        }
                      }}
                    />
                    <div class="compose-bar">
                      <label>
                        <Sparkles size={14} />
                        <select
                          aria-label={t.chat.modelAriaLabel}
                          value={session().model ?? ""}
                          onChange={(event) => setSessions(hostKey(selectedHost()), "model", event.currentTarget.value)}
                        >
                          <Show when={!session().models?.length}>
                            <option value="">{t.chat.loadingModels}</option>
                          </Show>
                          <For each={session().models}>{(model) => <option value={model.id}>{model.label}</option>}</For>
                        </select>
                      </label>
                      <Show
                        when={chat()?.pending}
                        fallback={
                          <button
                            class="send"
                            title={t.chat.sendMessage}
                            aria-label={t.chat.sendMessage}
                            disabled={!ready() || !drafts[chatKey()]?.trim()}
                          >
                            <ArrowUp size={18} />
                          </button>
                        }
                      >
                        <button
                          type="button"
                          class="chat-stop secondary"
                          disabled={chat()?.stopping}
                          onClick={() => void stopChat()}
                        >
                          <Square size={14} />
                          {chat()?.stopping ? reviewText.chat.stopping : reviewText.chat.stop}
                        </button>
                      </Show>
                    </div>
                  </form>
                  <div class="compose-foot">
                    {t.chat.connectedViaSsh} <span /> {current()?.alias} <span /> {t.chat.enterToSend}
                    <Show when={selectedCascade()}>
                      <span />
                      <MessageSquare size={11} />
                      {t.chat.resumedBadge}
                    </Show>
                  </div>
                </div>
              </div>

            </div>
          </Show>
        </Show>
        </div>
      </main>
      <aside class="inspector" hidden={!inspector()} aria-label={ui("panel")}>
        <nav class="panel-tabs" aria-label={ui("workspaceViews")}><For each={[{ name: "Files" as const, icon: Folder }, { name: "Changes" as const, icon: GitCompareArrows }, { name: "Terminal" as const, icon: Terminal }, { name: "Swarm" as const, icon: LayoutGrid }, { name: "Usage" as const, icon: Sparkles }]}>{(item) => <button classList={{ selected: tab() === item.name }} aria-current={tab() === item.name ? "page" : undefined} onClick={() => selectPanel(item.name)}><item.icon size={13} />{ui(item.name)}<Show when={item.name === "Changes" && chat()?.diffs?.length}><span class="count">{chat()?.diffs?.length}</span></Show><Show when={item.name === "Terminal" && terminalCount() > 0}><span class="count">{terminalCount()}</span></Show></button>}</For><button class="icon panel-close" aria-label={ui("hideDetails")} onClick={() => setInspector(false)}><X size={14} /></button></nav>
        <div class="panel-context"><Folder size={13} /><span title={selectedPath()}>{selectedPath() ? basename(selectedPath()) : ui("workspace")}</span><Show when={tab() === "Usage"}><span class="preview-badge">{ui("preview")}</span></Show></div>
          <For each={workbenches()}>
            {(item) => (
              <ProjectFiles
                host={item.host}
                project={item.project}
                connected={projectPaths(item.host).includes(item.project) && (sessions[hostKey(item.host)]?.phase === "online" || !!sessions[hostKey(item.host)]?.filesReady)}
                visible={inspector() && tab() === "Files" && isConfiguredProject() && selectedHost() === item.host && selectedPath() === item.project}
              />
            )}
          </For>
              <Show when={inspector() && tab() === "Swarm" && session().phase === "online" && isConfiguredProject() && chatKey()} keyed>
                <SwarmBoard
                  host={selectedHost()}
                  project={selectedPath()}
                  ready={ready()}
                  busy={!!chat()?.pending}
                  onLaunch={(prompt) => send(`/swarm ${prompt}`)}
                  onClose={() => setInspector(false)}
                />
              </Show>

              <Show when={inspector() && tab() === "Changes" && session().phase === "online" && isConfiguredProject() && chatKey()} keyed>
                {(key) => {
                  const [host, project] = JSON.parse(key) as [string, string, string];
                  const epoch = epochs.get(host);
                  return (
                    <DiffReview
                      host={host}
                      project={project}
                      items={chats[key]?.diffs ?? []}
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
                visible={inspector() && tab() === "Terminal"}
                host={selectedHost()}
                cwd={selectedPath()}
                onCountChange={setTerminalCount}
              />
        <Show when={tab() === "Usage" || tab() === "Files" && !isConfiguredProject() || (tab() === "Swarm" || tab() === "Changes") && (!isConfiguredProject() || session().phase !== "online")}>
          <div class="feature-placeholder"><div class="emblem">{tab() === "Files" ? <Folder size={25} /> : tab() === "Swarm" ? <LayoutGrid size={25} /> : tab() === "Changes" ? <GitCompareArrows size={25} /> : <Sparkles size={25} />}</div><h1>{ui(tab() === "Files" ? "filesTitle" : tab() === "Swarm" ? "swarmTitle" : tab() === "Changes" ? "changesTitle" : "usageTitle")}</h1><p>{tab() === "Usage" ? ui("usageDescription") : ui("selectProject")}</p><Show when={tab() === "Usage"}><span class="not-connected"><i />{ui("notConnected")}</span></Show></div>
        </Show>
      </aside>
      </div>
      <Show when={adding()}>
        <dialog class="dialog" ref={(element) => queueMicrotask(() => element.showModal())} aria-labelledby="add-title" onClose={closeAdd} onCancel={(event) => { event.preventDefault(); closeAdd(); }}>
          <form
            onSubmit={addProject}
          >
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
            <p>
              {t.dialog.addProjectDescPrefix}
              <strong>{adding()}</strong>
              {t.dialog.addProjectDescSuffix}
            </p>
            <label for="remote-path">{t.dialog.remotePathLabel}</label>
            <input
              id="remote-path"
              autofocus
              placeholder={t.dialog.remotePathPlaceholder}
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
    </div>
  );
}

function SwitchPhase(props: {
  phase: Phase;
  connect: () => unknown;
  add: () => unknown;
  open: () => unknown;
  submit: () => unknown;
  callback: string;
  setCallback: (value: string) => unknown;
}) {
  return (
    <>
      <Show when={props.phase === "offline"}>
        <p>{t.empty.offlineDescription}</p>
        <button class="primary" onClick={props.connect}>
          {t.empty.connectToHost} <ArrowRight size={16} />
        </button>
      </Show>
      <Show when={props.phase === "connecting" || props.phase === "starting"}>
        <p>{t.empty.startingDescription}</p>
        <div class="progress">
          <i class="connecting" /> {t.phase[props.phase]}…
        </div>
      </Show>
      <Show when={props.phase === "online"}>
        <p>{t.empty.onlineNoProjectDescription}</p>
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
            <CircleHelp size={14} /> {t.empty.authNote}
          </span>
        </form>
      </Show>
    </>
  );
}

render(() => <App />, document.getElementById("root")!);
