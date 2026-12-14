import { Channel, invoke } from "@tauri-apps/api/core";
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Files,
  Folder,
  FolderPlus,
  GitCompareArrows,
  Globe2,
  History,
  LayoutGrid,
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
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import { ApprovalCard, approvalKey, type PendingApproval } from "./components/ApprovalCard";
import { DiffReview, DiffStats, type FileDiffItem } from "./components/DiffReview";
import { t as reviewText } from "./i18n";
import ProjectFiles from "./project-files";
import { SwarmBoard } from "./SwarmBoard";
import { editorText, formatRelativeTime, messages as t, swarm } from "./locales/zh-CN";
import "./style.css";

type Host = { alias: string; hostname: string; user: string; port: number };
type Phase = "offline" | "connecting" | "starting" | "signIn" | "authorizing" | "online";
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

function App() {
  const [hosts, setHosts] = createSignal<Host[]>([]);
  const [projects, setProjects] = createSignal<Record<string, string[]>>({});
  const [selectedHost, selectHost] = createSignal("");
  const [selectedPath, selectPath] = createSignal("");
  const [selectedCascade, selectCascade] = createSignal("");
  const [collapsed, setCollapsed] = createStore<Record<string, boolean>>({});
  const [sessions, setSessions] = createStore<
    Record<string, { phase: Phase; filesReady?: boolean; models?: Model[]; model?: string; error?: string }>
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
  const [boardOpen, setBoardOpen] = createSignal(false);
  const [diffOpen, setDiffOpen] = createSignal(false);
  const [workbenches, setWorkbenches] = createSignal<{ host: string; project: string }[]>([]);
  const [filesVisible, showFiles] = createSignal(false);
  let messageList: HTMLDivElement | undefined;
  let loadSeq = 0;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const epochs = new Map<string, number>();

  const current = createMemo(() => hosts().find((host) => host.alias === selectedHost()));
  const session = () => sessions[selectedHost()] ?? { phase: "offline" as Phase };
  const hostHistory = (host: string) => history[host] ?? { items: [] };
  const chatKey = () => makeChatKey(selectedHost(), selectedPath(), selectedCascade());
  const chat = () => chats[chatKey()];
  const diffStats = createMemo(() => (chat()?.diffs ?? []).reduce(
    (total, item) => ({ additions: total.additions + item.additions, deletions: total.deletions + item.deletions }),
    { additions: 0, deletions: 0 },
  ));
  const isConfiguredProject = createMemo(() => {
    const host = selectedHost();
    const path = selectedPath();
    return !!path && (projects()[host] ?? []).includes(path);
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

  function toggleFiles() {
    if (!filesVisible() && !workbenches().some((item) => item.host === selectedHost() && item.project === selectedPath())) {
      setWorkbenches((items) => [...items, { host: selectedHost(), project: selectedPath() }]);
    }
    if (!filesVisible()) {
      setBoardOpen(false);
      setDiffOpen(false);
    }
    showFiles(!filesVisible());
  }

  function toggleBoard() {
    if (!boardOpen()) {
      showFiles(false);
      setDiffOpen(false);
    }
    setBoardOpen(!boardOpen());
  }

  function toggleDiff() {
    if (!diffOpen()) {
      showFiles(false);
      setBoardOpen(false);
    }
    setDiffOpen(!diffOpen());
  }

  function conversationsForProject(host: string, projectPath: string): ConversationSummary[] {
    const target = normalizePath(projectPath);
    return hostHistory(host).items.filter(
      (item) => !item.archived && item.workspacePaths.some((p) => normalizePath(p) === target),
    );
  }

  function unmappedConversations(host: string): ConversationSummary[] {
    const configured = new Set((projects()[host] ?? []).map(normalizePath));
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
        if (sessions[host.alias]?.phase === "online") {
          void loadHistory(host.alias, epochs.get(host.alias));
        }
      }
    } catch (error) {
      setImportError(String(error));
    }
  }
  onMount(refresh);
  onCleanup(() => timers.forEach(clearTimeout));

  function open(alias: string, path = "", cascadeId = "") {
    if (alias !== selectedHost() || path !== selectedPath()) {
      showFiles(false);
      setDiffOpen(false);
    }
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
    for (const path of projects()[host] ?? []) {
      setChats(JSON.stringify([host, path]), { messages: [], pending: false, stopping: false, error: undefined, approvals: [], diffs: [] });
    }
    if (selectedHost() === host) setDiffOpen(false);
  }

  function finishDisconnect(host: string) {
    clearPoll(host);
    epochs.set(host, (epochs.get(host) ?? 0) + 1);
    setSessions(host, { phase: "offline", filesReady: false, models: undefined, model: undefined, error: undefined });
    setHistory(host, { items: [], loading: false, error: undefined });
    if (selectedHost() === host) {
      selectCascade("");
      setDiffOpen(false);
    }
    for (const key of Object.keys(chats)) {
      if (key.startsWith(`["${host}",`)) {
        setChats(key, { messages: [], loading: false, pending: false, stopping: false, error: undefined, approvals: [], diffs: [] });
      }
    }
  }

  async function loadHistory(host: string, epoch = epochs.get(host)) {
    if (epochs.get(host) !== epoch) return;
    setHistory(host, { items: hostHistory(host).items, loading: true, error: undefined });
    try {
      const items = await invoke<ConversationSummary[]>("list_conversations", { host });
      if (epochs.get(host) === epoch) {
        setHistory(host, { items, loading: false, error: undefined });
      }
    } catch (error) {
      if (epochs.get(host) === epoch) {
        setHistory(host, { items: hostHistory(host).items, loading: false, error: String(error) });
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
      setHistory(
        host,
        "items",
        hostHistory(host).items.filter((item) => item.cascadeId !== conv.cascadeId),
      );
      if (selectedHost() === host && selectedCascade() === conv.cascadeId) {
        selectCascade("");
      }
    } catch (error) {
      if (epochs.get(host) === epoch) {
        setHistory(host, "error", String(error));
      }
    }
  }

  async function poll(host: string, epoch: number, attempt = 0) {
    if (epochs.get(host) !== epoch) return;
    try {
      const { phase, filesReady } = await invoke<{ phase: Phase; filesReady: boolean }>("host_status", { host });
      if (epochs.get(host) !== epoch) return;
      setSessions(host, { phase, filesReady });
      if (phase === "online") {
        const models = await invoke<Model[]>("model_catalog", { host });
        if (epochs.get(host) === epoch) {
          setSessions(host, { models, model: models[0]?.id, error: undefined });
          void loadHistory(host, epoch);
        }
      } else if (phase !== "signIn" && attempt < 12) {
        timers.set(host, setTimeout(() => void poll(host, epoch, attempt + 1), 1100));
      } else if (phase !== "signIn") {
        setSessions(host, {
          phase: phase === "authorizing" ? "signIn" : phase,
          error: t.empty.hostNotReadyError,
        });
      }
    } catch (error) {
      if (epochs.get(host) === epoch) setSessions(host, { error: String(error) });
    }
  }

  async function connect(host: string) {
    clearPoll(host);
    const epoch = (epochs.get(host) ?? 0) + 1;
    epochs.set(host, epoch);
    setSessions(host, { phase: "connecting", filesReady: false, error: undefined, models: undefined, model: undefined });
    try {
      await invoke("connect", { host });
      if (epochs.get(host) === epoch) await poll(host, epoch);
    } catch (error) {
      if (epochs.get(host) === epoch) setSessions(host, { phase: "offline", error: String(error) });
    }
  }

  async function disconnect(host: string) {
    clearPoll(host);
    epochs.set(host, (epochs.get(host) ?? 0) + 1);
    try {
      await invoke("disconnect", { host });
      finishDisconnect(host);
    } catch (error) {
      setSessions(host, "error", String(error));
    }
  }

  async function login(action: "open_login" | "submit_login") {
    const host = selectedHost();
    const epoch = epochs.get(host);
    setSessions(host, "error", undefined);
    try {
      await invoke(action, action === "submit_login" ? { host, callback: callback() } : { host });
      if (action === "submit_login" && epochs.get(host) === epoch) {
        if (selectedHost() === host) setCallback("");
        await poll(host, epoch!);
      }
    } catch (error) {
      if (epochs.get(host) === epoch) setSessions(host, "error", String(error));
    }
  }

  function showAdd(host: string, initialPath = "") {
    setAdding(host);
    setNewPath(initialPath);
    setProjectError("");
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
      setCollapsed(host, false);
      open(host, path, selectedCascade());
      setAdding("");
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
        <div class="brand">
          <div class="logo">
            <Sparkles size={19} />
          </div>
          <div>
            <strong>{t.brand.name}</strong>
            <span>{t.brand.subtitle}</span>
          </div>
        </div>
        <div class="rail-actions">
          <button
            class="new-chat-btn"
            disabled={!ready()}
            onClick={() => startNewChat()}
            title={t.sidebar.newChat}
          >
            <Plus size={15} />
            <span>{t.sidebar.newChat}</span>
          </button>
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
              <For each={hosts()}>
                {(host) => {
                  const hostOnline = () => sessions[host.alias]?.phase === "online";
                  const unmapped = () => (hostOnline() ? unmappedConversations(host.alias) : []);
                  return (
                    <div class="host-group">
                      <div class="host-row" classList={{ chosen: selectedHost() === host.alias && !selectedPath() }}>
                        <button
                          class="icon caret"
                          aria-label={collapsed[host.alias] ? t.sidebar.expandHost : t.sidebar.collapseHost}
                          onClick={() => setCollapsed(host.alias, !collapsed[host.alias])}
                        >
                          <Show when={collapsed[host.alias]} fallback={<ChevronDown size={13} />}>
                            <ChevronRight size={13} />
                          </Show>
                        </button>
                        <button class="host-name" onClick={() => open(host.alias)}>
                          <Server size={15} />
                          <span>{host.alias}</span>
                          <span class="ssh-pill">{t.sidebar.sshBadge}</span>
                          <i class={sessions[host.alias]?.phase ?? "offline"} />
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
                      <Show when={!collapsed[host.alias]}>
                        <div class="branches">
                          <For each={projects()[host.alias] ?? []}>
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
                          <Show when={!(projects()[host.alias]?.length)}>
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
        <div class="rail-foot">
          <Terminal size={14} />
          <span>~/.ssh/config</span>
          <span class="version">{t.brand.version}</span>
        </div>
      </aside>
      <main>
        <header class="topbar">
          <div class="breadcrumbs">
            <Globe2 size={16} />
            <span>{current()?.alias ?? t.topbar.workspace}</span>
            <Show when={selectedPath()}>
              <ChevronRight size={13} />
              <span>{basename(selectedPath())}</span>
            </Show>
            <Show when={session().phase === "online" && (selectedPath() || selectedCascade())}>
              <ChevronRight size={13} />
              <strong>{activeTitle()}</strong>
            </Show>
          </div>
          <Show when={current()}>
            <div class="connection">
              <Show when={canBrowse()}>
                <button
                  class="icon"
                  title={filesVisible() ? editorText.hide : editorText.reveal}
                  aria-label={filesVisible() ? editorText.hide : editorText.reveal}
                  aria-pressed={filesVisible()}
                  onClick={toggleFiles}
                >
                  <Files size={16} />
                </button>
              </Show>
              <i class={filesVisible() && canBrowse() ? "online" : session().phase} />
              {filesVisible() && canBrowse() ? editorText.filesReady : t.phase[session().phase]}
              <Show when={session().phase !== "offline" && session().phase !== "connecting"}>
                <button
                  class="icon"
                  title={t.topbar.disconnectHost}
                  aria-label={t.topbar.disconnectHost}
                  onClick={() => disconnect(selectedHost())}
                >
                  <Unplug size={15} />
                </button>
              </Show>
            </div>
          </Show>
        </header>
        <div class="project-workspace" classList={{ "files-visible": filesVisible() && canBrowse() }}>
          <For each={workbenches()}>
            {(item) => (
              <ProjectFiles
                host={item.host}
                project={item.project}
                connected={sessions[item.host]?.phase === "online" || !!sessions[item.host]?.filesReady}
                visible={filesVisible() && selectedHost() === item.host && selectedPath() === item.project}
              />
            )}
          </For>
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
            <div class="project-content" classList={{ "swarm-open": boardOpen(), "diff-open": diffOpen() }}>
              <div class="project-chat">
                <div class="chat-header">
                  <div class="chat-header-title">
                    <span class="eyebrow">{t.chat.agentEyebrow}</span>
                    <h1>{activeTitle()}</h1>
                  </div>
                  <div class="chat-header-meta">
                    <Show when={selectedPath()}>
                      <div class="path">
                        <Folder size={14} />
                        <span title={selectedPath()}>{selectedPath()}</span>
                      </div>
                    </Show>
                    <div class="chat-header-actions">
                      <button
                        type="button"
                        class="icon-btn"
                        title={t.sidebar.refreshHistory}
                        aria-label={t.sidebar.refreshHistory}
                        onClick={() => void loadHistory(selectedHost())}
                      >
                        <RefreshCw size={14} classList={{ spin: !!hostHistory(selectedHost()).loading }} />
                      </button>
                      <Show when={isConfiguredProject()}>
                        <button
                          type="button"
                          class="icon-btn"
                          title={t.sidebar.newChat}
                          aria-label={t.sidebar.newChat}
                          onClick={() => startNewChat()}
                        >
                          <Plus size={14} />
                          <span>{t.sidebar.newChat}</span>
                        </button>
                        <button
                          type="button"
                          class="swarm-toggle"
                          aria-pressed={boardOpen()}
                          title={boardOpen() ? swarm.close : swarm.open}
                          onClick={toggleBoard}
                        >
                          <LayoutGrid size={14} />
                          {swarm.title}
                        </button>
                        <button
                          type="button"
                          class="diff-toggle"
                          aria-pressed={diffOpen()}
                          title={diffOpen() ? reviewText.diff.close : reviewText.diff.open}
                          onClick={toggleDiff}
                        >
                          <GitCompareArrows size={14} />
                          {reviewText.diff.title}
                          <span class="diff-count">{reviewText.diff.fileCount(chat()?.diffs?.length ?? 0)}</span>
                          <DiffStats additions={diffStats().additions} deletions={diffStats().deletions} />
                        </button>
                      </Show>
                    </div>
                  </div>
                </div>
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
                          <div class="emblem">
                            <Sparkles size={26} />
                          </div>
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
                              <article class="message">
                                <div class={"avatar " + message.role}>
                                  {message.role === "assistant" ? <Sparkles size={15} /> : t.chat.roleYou}
                                </div>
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
                          onChange={(event) => setSessions(selectedHost(), "model", event.currentTarget.value)}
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
              <Show when={boardOpen() && isConfiguredProject() && chatKey()} keyed>
                <SwarmBoard
                  host={selectedHost()}
                  project={selectedPath()}
                  ready={ready()}
                  busy={!!chat()?.pending}
                  onLaunch={(prompt) => send(`/swarm ${prompt}`)}
                  onClose={() => setBoardOpen(false)}
                />
              </Show>
              <Show when={diffOpen() && isConfiguredProject() && chatKey()} keyed>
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
                      onClose={() => setDiffOpen(false)}
                    />
                  );
                }}
              </Show>
            </div>
          </Show>
        </Show>
        </div>
      </main>
      <Show when={adding()}>
        <div class="overlay">
          <form
            class="dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="add-title"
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
                onClick={() => setAdding("")}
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
              <button type="button" class="secondary" onClick={() => setAdding("")}>
                {t.dialog.cancel}
              </button>
              <button class="primary" disabled={addingBusy() || !newPath().trim()}>
                {t.dialog.addFolder}
              </button>
            </div>
          </form>
        </div>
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
