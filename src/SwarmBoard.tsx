import { invoke } from "./lib/backend";
import {
  Archive,
  ArrowLeft,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Cpu,
  Layers,
  LayoutGrid,
  MessageSquare,
  Plus,
  RefreshCw,
  Square,
  Target,
  Users,
  X,
} from "lucide-solid";
import { For, JSX, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { commonText, swarm as t } from "./locales/zh-CN";
import "./swarm.css";
import { SwarmScene } from "./components/SwarmScene";
import { ICON_SIZE } from "./components/ui";
import { applyScopedTokens } from "./lib/swarm-skin";
import { useSwarmSkin } from "./plugins/swarmSkin";

type Status = "running" | "stopping" | "idle" | "killed" | "unknown";
type DisplayStatus = Status | "standby";
type SyncPillState = "live" | "standby" | "ended" | "error" | "hidden";
type SwarmGoal = { title: string; line: string };
type SwarmThread = { id: string; title: string; goal: string; tasks: string[] };
type Member = {
  id: string;
  name: string | null;
  status: Status;
  model?: string | null;
  brief?: string | null;
  lastPostSeq?: number | null;
  lastPostPreview?: string | null;
};
type Message = {
  seq: number;
  agent: string;
  text: string;
  time?: string | null;
};
type Board = {
  title?: string | null;
  goal?: SwarmGoal | null;
  threads: SwarmThread[];
  members: Member[];
  messages: Message[];
};
type Entry = { role: "user" | "agent" | "error"; text: string };
type ViewTab = "overview" | "feed";

const STATUS_ORDER: Record<Status, number> = {
  running: 0,
  stopping: 1,
  idle: 2,
  unknown: 3,
  killed: 4,
};

const memberName = (member: Member) => member.name ?? t.coordinator;

const ACTIVE_POLL_MS = 3000;
const IDLE_POLL_MS = 12000;

function isMonitorMember(member: Member): boolean {
  return member.name !== null && /^monitor(?:-\d+)?$/i.test(member.name.trim());
}

function displayMemberBrief(member: Member): string | null {
  if (!member.brief) return null;
  if (isMonitorMember(member)) return t.monitorBrief;
  return member.brief;
}

function statusLabel(status: DisplayStatus, monitorPassive = false): string {
  switch (status) {
    case "running":
      return commonText.running;
    case "stopping":
      return t.stopping;
    case "idle":
      return t.idle;
    case "standby":
      return monitorPassive ? t.monitorStandby : t.monitorWatching;
    case "killed":
      return t.killed;
    default:
      return t.unknown;
  }
}

function agentTone(agent: string): string {
  if (agent === "coordinator") return "coord";
  let hash = 0;
  for (let i = 0; i < agent.length; i++) {
    hash = (hash * 31 + agent.charCodeAt(i)) >>> 0;
  }
  return `tone-${hash % 4}`;
}

function formatMessageTime(raw?: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    const dt = new Date(parsed);
    const hh = String(dt.getHours()).padStart(2, "0");
    const mm = String(dt.getMinutes()).padStart(2, "0");
    const ss = String(dt.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }
  return trimmed;
}

function isLongMessage(text: string): boolean {
  return text.split("\n").length > 6 || text.length > 440;
}

function matchesThread(member: Member, thread: SwarmThread): boolean {
  if (!member.name) return false;
  const name = member.name.trim().toLowerCase();
  return thread.tasks.some((task) => {
    const norm = task.trim().toLowerCase();
    if (!norm) return false;
    if (norm === name) return true;
    if (norm.startsWith(`${name}:`) || norm.startsWith(`${name} `) || norm.startsWith(`${name}(`)) return true;
    if (name.startsWith(`${norm}-`)) return true;
    return false;
  });
}

function badgeKind(tag: string): string {
  const lower = tag.toLowerCase();
  if (lower === "done") return "done";
  if (lower === "verified") return "verified";
  if (lower === "stall" || lower === "blocked" || lower === "failed") return "stall";
  return "warn";
}

function renderRichMessageText(
  text: string,
  onSelectAgent?: (agentName: string) => void,
  canJumpAgent?: (agentName: string) => boolean,
): JSX.Element[] {
  const nodes: JSX.Element[] = [];
  const tokenRegex = /(@[a-zA-Z0-9_-]+|\[(?:done|verified|stall|blocked|quota|wip|failed)\])/gi;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("@")) {
      const target = token.slice(1);
      const jumpable = !!onSelectAgent && !!canJumpAgent && canJumpAgent(target);
      if (jumpable) {
        nodes.push(
          <button
            type="button"
            class="swarm-mention clickable"
            title={t.viewTranscript}
            onClick={(e) => {
              e.stopPropagation();
              onSelectAgent(target);
            }}
          >
            {token}
          </button>,
        );
      } else {
        nodes.push(<span class="swarm-mention">{token}</span>);
      }
    } else {
      const inner = token.slice(1, -1);
      nodes.push(<span class={`swarm-tag-badge ${badgeKind(inner)}`}>{token}</span>);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export function SwarmBoard(props: {
  host: string;
  project: string;
  cascadeId: string;
  busy: boolean;
  ready: boolean;
  onLaunch: (prompt: string) => Promise<boolean>;
  onClose: () => void;
  embedded?: boolean;
}) {
  const [board, setBoard] = createStore<Board>({
    title: null,
    goal: null,
    threads: [],
    members: [],
    messages: [],
  });
  const [loaded, setLoaded] = createSignal(false);
  const [error, setError] = createSignal("");
  const [actionError, setActionError] = createSignal("");
  const [active, setActive] = createSignal("");
  const [viewTab, setViewTab] = createSignal<ViewTab>("overview");
  const [composerOpen, setComposerOpen] = createSignal(false);
  const [showKilled, setShowKilled] = createSignal(false);
  const [newestFirst, setNewestFirst] = createSignal(true);
  const [expandedSeqs, setExpandedSeqs] = createSignal<Set<number>>(new Set());
  const [transcript, setTranscript] = createSignal<Entry[]>();
  const [transcriptError, setTranscriptError] = createSignal("");
  const [task, setTask] = createSignal("");
  const [name, setName] = createSignal("");
  const [stopping, setStopping] = createSignal("");
  const [requesting, setRequesting] = createSignal(false);
  const [manualRefreshing, setManualRefreshing] = createSignal(false);
  const swarmSkin = useSwarmSkin();
  let panelEl!: HTMLElement;
  const appliedPanelTokens = new Set<string>();

  createEffect(() => {
    const tokens = swarmSkin()?.panelTokens ?? {};
    applyScopedTokens(panelEl, tokens as Record<string, string>, appliedPanelTokens);
  });
  onCleanup(() => {
    applyScopedTokens(panelEl, {}, appliedPanelTokens);
  });

  let disposed = false;
  let loading = false;
  let timer: ReturnType<typeof setTimeout>;

  const scope = () => ({ host: props.host, project: props.project, cascadeId: props.cascadeId });
  const member = createMemo(() => board.members.find((entry) => entry.id === active()));
  const hasTeam = createMemo(() => board.members.length > 0);
  const canLaunch = () =>
    !!task().trim() && (!hasTeam() || !!name().trim()) && props.ready && !props.busy && !requesting();

  const regularWorkers = createMemo(() =>
    board.members.filter((m) => m.name !== null && !isMonitorMember(m)),
  );
  const coordinatorMember = createMemo(() => board.members.find((m) => m.name === null));
  const allWorkersEndedAndCoordIdle = createMemo(() => {
    const workers = regularWorkers();
    if (workers.length === 0) return false;
    if (!workers.every((m) => m.status === "killed")) return false;
    const coord = coordinatorMember();
    return !coord || coord.status === "idle" || coord.status === "killed";
  });

  function resolveDisplayStatus(entry: Member): DisplayStatus {
    if (entry.status === "running" || entry.status === "stopping" || entry.status === "killed") {
      return entry.status;
    }
    if (isMonitorMember(entry)) {
      if (entry.status === "unknown") return "standby";
      if (entry.status === "idle" && allWorkersEndedAndCoordIdle()) return "standby";
    }
    return entry.status;
  }

  const runningCount = createMemo(
    () => board.members.filter((m) => m.status === "running" || m.status === "stopping").length,
  );
  const waitingCount = createMemo(
    () =>
      board.members.filter((m) => {
        const s = resolveDisplayStatus(m);
        return s === "idle" || s === "standby";
      }).length,
  );
  const unknownCount = createMemo(
    () => board.members.filter((m) => resolveDisplayStatus(m) === "unknown").length,
  );
  const killedCount = createMemo(() => board.members.filter((m) => m.status === "killed").length);

  const allTeamEnded = createMemo(() => {
    if (!hasTeam() || runningCount() > 0) return false;
    if (board.members.every((m) => m.status === "killed")) return true;
    return allWorkersEndedAndCoordIdle();
  });

  const syncPillState = createMemo<SyncPillState>(() => {
    if (error()) return "error";
    if (!hasTeam()) return "hidden";
    if (runningCount() > 0) return "live";
    if (allTeamEnded()) return "ended";
    return "standby";
  });

  const syncPillLabel = createMemo(() => {
    switch (syncPillState()) {
      case "live":
        return t.live;
      case "standby":
        return t.standby;
      case "ended":
        return t.ended;
      case "error":
        return t.syncError;
      default:
        return "";
    }
  });

  const activeMembers = createMemo(() =>
    board.members
      .filter((m) => m.status !== "killed")
      .slice()
      .sort((a, b) => {
        if (a.name === null && b.name !== null) return -1;
        if (b.name === null && a.name !== null) return 1;
        return STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
      }),
  );

  const killedMembers = createMemo(() => board.members.filter((m) => m.status === "killed"));

  const threadGroups = createMemo(() => {
    const activeList = activeMembers();
    const killedList = killedMembers();
    const assignedActiveIds = new Set<string>();

    const groups = board.threads.map((thread) => {
      const matchedActive = activeList.filter((m) => matchesThread(m, thread));
      for (const m of matchedActive) assignedActiveIds.add(m.id);
      const matchedKilled = killedList.filter((m) => matchesThread(m, thread));
      return {
        thread,
        active: matchedActive,
        killedCount: matchedKilled.length,
      };
    });

    const ungroupedActive = activeList.filter((m) => !assignedActiveIds.has(m.id));
    return { groups, ungroupedActive };
  });

  const sortedMessages = createMemo(() => {
    const list = board.messages.slice();
    if (newestFirst()) list.reverse();
    return list;
  });

  const headerTitle = createMemo(() => board.title || board.goal?.title || t.title);

  const showGoalCard = createMemo(() => {
    const g = board.goal;
    if (!g) return false;
    return !!(g.title || g.line);
  });

  function findMemberByAgent(agent: string): Member | undefined {
    if (agent === "coordinator") {
      return board.members.find((m) => m.name === null);
    }
    return board.members.find((m) => m.name === agent);
  }

  function jumpToAgent(agent: string) {
    const target = findMemberByAgent(agent);
    if (target) setActive(target.id);
  }

  function toggleExpanded(seq: number) {
    setExpandedSeqs((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  }

  async function refresh(manual = false) {
    if (disposed || loading) return;
    clearTimeout(timer);
    if (!props.cascadeId.trim()) {
      setBoard("title", null);
      setBoard("goal", null);
      setBoard("threads", []);
      setBoard("members", []);
      setBoard("messages", []);
      setActive("");
      setLoaded(true);
      setError("");
      return;
    }
    loading = true;
    if (manual) setManualRefreshing(true);
    try {
      const snapshot = await invoke<Board>("swarm_snapshot", scope());
      if (!disposed) {
        setBoard("title", snapshot.title ?? null);
        setBoard("goal", reconcile(snapshot.goal ?? null));
        setBoard("threads", reconcile(snapshot.threads ?? [], { key: "id" }));
        setBoard("members", reconcile(snapshot.members ?? [], { key: "id" }));
        setBoard("messages", reconcile(snapshot.messages ?? [], { key: "seq" }));
        setLoaded(true);
        setError("");
        if (active() && !(snapshot.members ?? []).some((entry) => entry.id === active())) {
          setActive("");
        }
      }
    } catch (err) {
      if (!disposed) setError(String(err));
    } finally {
      loading = false;
      if (manual && !disposed) setManualRefreshing(false);
      if (!disposed) {
        const interval =
          !hasTeam() || (allTeamEnded() && runningCount() === 0) ? IDLE_POLL_MS : ACTIVE_POLL_MS;
        timer = setTimeout(() => void refresh(), interval);
      }
    }
  }

  onMount(() => {
    const onVisibility = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() => document.removeEventListener("visibilitychange", onVisibility));
    void refresh();
  });
  onCleanup(() => {
    disposed = true;
    clearTimeout(timer);
  });

  createEffect(() => {
    const id = active();
    setTranscript(undefined);
    setTranscriptError("");
    if (!id) return;
    let closed = false;
    let next: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const entries = await invoke<Entry[]>("swarm_transcript", { ...scope(), member: id });
        if (!closed) {
          setTranscript(entries);
          setTranscriptError("");
        }
      } catch (err) {
        if (!closed) setTranscriptError(String(err));
      } finally {
        if (!closed) {
          const current = board.members.find((entry) => entry.id === id);
          const delay =
            current?.status === "killed" && runningCount() === 0 ? IDLE_POLL_MS : ACTIVE_POLL_MS;
          next = setTimeout(() => void update(), delay);
        }
      }
    }
    void update();
    onCleanup(() => {
      closed = true;
      clearTimeout(next);
    });
  });

  async function launch(event: SubmitEvent) {
    event.preventDefault();
    if (!canLaunch()) return;
    const prompt = task().trim();
    const worker = hasTeam() ? name().trim() : "";
    setActionError("");
    setRequesting(true);
    try {
      if (await props.onLaunch(worker ? t.addPrompt(worker, prompt) : prompt)) {
        setTask("");
        setName("");
        setComposerOpen(false);
      } else {
        setActionError(t.launchError);
      }
    } finally {
      setRequesting(false);
      void refresh();
    }
  }

  async function stop(entry: Member) {
    if (stopping() || entry.status !== "running") return;
    setActionError("");
    setStopping(entry.id);
    try {
      await invoke("swarm_stop", { ...scope(), member: entry.id });
      await refresh();
    } catch (err) {
      setActionError(`${t.stopError}：${String(err)}`);
    } finally {
      setStopping("");
    }
  }

  function renderMemberCard(entry: Member, compact = false) {
    const isCoordinator = entry.name === null;
    const displayStatus = () => resolveDisplayStatus(entry);
    const briefText = () => displayMemberBrief(entry);
    const previewText = () => entry.lastPostPreview || briefText() || "";
    const showSecondaryPreview = () =>
      !compact && !!briefText() && !!entry.lastPostPreview && briefText() !== entry.lastPostPreview;

    return (
      <div
        class="swarm-member-card"
        classList={{
          compact,
          killed: entry.status === "killed",
          running: entry.status === "running",
          coordinator: isCoordinator,
          standby: displayStatus() === "standby",
        }}
        role="button"
        tabindex="0"
        title={t.viewTranscript}
        onClick={() => setActive(entry.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setActive(entry.id);
          }
        }}
      >
        <div class="swarm-member-card-top">
          <div class="swarm-member-identity">
            <span class={`swarm-dot ${displayStatus()}`} aria-hidden="true" />
            <strong class="swarm-member-name">{memberName(entry)}</strong>
            <Show when={entry.model}>
              {(model) => (
                <span class="swarm-model-pill" title={model()}>
                  <Cpu size={ICON_SIZE.xs} />
                  <span>{model()}</span>
                </span>
              )}
            </Show>
          </div>
          <div class="swarm-member-card-actions">
            <Show when={entry.status === "running"}>
              <button
                type="button"
                class="swarm-card-stop"
                title={t.stop}
                disabled={!!stopping()}
                onClick={(e) => {
                  e.stopPropagation();
                  void stop(entry);
                }}
              >
                <Square size={ICON_SIZE.xs} />
                <span>{t.stopShort}</span>
              </button>
            </Show>
            <span class={`swarm-status-pill ${displayStatus()}`}>
              {statusLabel(displayStatus(), allWorkersEndedAndCoordIdle())}
            </span>
          </div>
        </div>

        <Show when={showSecondaryPreview()}>
          <p class="swarm-member-brief">{briefText()}</p>
        </Show>

        <Show when={previewText()}>
          <div class="swarm-member-preview">
            <Show when={entry.lastPostSeq != null}>
              <span class="swarm-seq-chip">#{entry.lastPostSeq}</span>
            </Show>
            <span class="swarm-member-preview-text">{previewText()}</span>
          </div>
        </Show>
      </div>
    );
  }

  return (
    <aside
      ref={panelEl}
      class="swarm-panel"
      classList={{ embedded: !!props.embedded }}
      data-swarm-skin={swarmSkin()?.id || undefined}
      aria-label={t.title}
    >
      <Show
        when={member()}
        fallback={
          <>
            {/* Top Overview Header Card */}
            <header class="swarm-overview-header">
              <div class="swarm-overview-top">
                <div class="swarm-overview-title-wrap">
                  <div class="swarm-title-icon">
                    <LayoutGrid size={ICON_SIZE.sm} />
                  </div>
                  <div class="swarm-title-copy">
                    <div class="swarm-title-line">
                      <h2>{headerTitle()}</h2>
                      <Show when={syncPillState() !== "hidden"}>
                        <span
                          class={`swarm-live-pill ${syncPillState()}`}
                          title={syncPillState() === "error" ? error() || t.refreshError : syncPillLabel()}
                        >
                          <span class="swarm-live-dot" aria-hidden="true" />
                          <span>{syncPillLabel()}</span>
                        </span>
                      </Show>
                    </div>
                  </div>
                </div>
                <div class="swarm-header-actions">
                  <button
                    type="button"
                    class="swarm-add-btn"
                    classList={{ active: composerOpen() }}
                    aria-expanded={composerOpen()}
                    onClick={() => setComposerOpen((v) => !v)}
                  >
                    <Plus size={ICON_SIZE.sm} />
                    <span>{hasTeam() ? t.add : t.launch}</span>
                  </button>
                  <button
                    type="button"
                    class="swarm-icon-btn"
                    title={commonText.refresh}
                    aria-label={commonText.refresh}
                    onClick={() => void refresh(true)}
                  >
                    <RefreshCw size={ICON_SIZE.sm} classList={{ spin: manualRefreshing() }} />
                  </button>
                  <Show when={!props.embedded}>
                    <button
                      type="button"
                      class="swarm-icon-btn"
                      title={t.close}
                      aria-label={t.close}
                      onClick={props.onClose}
                    >
                      <X size={ICON_SIZE.sm} />
                    </button>
                  </Show>
                </div>
              </div>

              <Show when={showGoalCard()}>
                <div class="swarm-goal-banner">
                  <Target size={ICON_SIZE.sm} class="swarm-goal-icon" />
                  <div class="swarm-goal-copy">
                    <Show when={board.goal?.title && board.goal.title !== headerTitle()}>
                      <strong class="swarm-goal-title">{board.goal!.title}</strong>
                    </Show>
                    <Show when={board.goal?.line}>
                      <p class="swarm-goal-line">{board.goal!.line}</p>
                    </Show>
                  </div>
                </div>
              </Show>

              <Show when={hasTeam()}>
                <div class="swarm-stat-grid" role="group" aria-label={t.team}>
                  <button
                    type="button"
                    class="swarm-stat-chip running"
                    classList={{ active: runningCount() > 0 }}
                    onClick={() => setViewTab("overview")}
                  >
                    <span
                      class="swarm-dot"
                      classList={{ running: runningCount() > 0, muted: runningCount() === 0 }}
                      aria-hidden="true"
                    />
                    <span class="swarm-stat-label">{commonText.running}</span>
                    <strong class="swarm-stat-value">{runningCount()}</strong>
                  </button>
                  <button
                    type="button"
                    class="swarm-stat-chip waiting"
                    onClick={() => setViewTab("overview")}
                  >
                    <span
                      class="swarm-dot"
                      classList={{ idle: waitingCount() > 0, muted: waitingCount() === 0 }}
                      aria-hidden="true"
                    />
                    <span class="swarm-stat-label">{t.waiting}</span>
                    <strong class="swarm-stat-value">{waitingCount()}</strong>
                  </button>
                  <Show when={unknownCount() > 0}>
                    <button
                      type="button"
                      class="swarm-stat-chip unknown"
                      onClick={() => setViewTab("overview")}
                    >
                      <span class="swarm-dot unknown" aria-hidden="true" />
                      <span class="swarm-stat-label">{t.unknown}</span>
                      <strong class="swarm-stat-value">{unknownCount()}</strong>
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="swarm-stat-chip killed"
                    onClick={() => {
                      setViewTab("overview");
                      if (killedCount() > 0) setShowKilled(true);
                    }}
                  >
                    <span class="swarm-dot killed" aria-hidden="true" />
                    <span class="swarm-stat-label">{t.killed}</span>
                    <strong class="swarm-stat-value">{killedCount()}</strong>
                  </button>
                </div>
              </Show>
            </header>

            {/* Collapsible Add Member / Launch Drawer */}
            <Show when={composerOpen()}>
              <form class="swarm-compose-drawer" onSubmit={launch}>
                <div class="swarm-compose-header">
                  <strong>{hasTeam() ? t.composeAddTitle : t.composeLaunchTitle}</strong>
                  <button
                    type="button"
                    class="swarm-icon-btn"
                    title={commonText.cancel}
                    aria-label={commonText.cancel}
                    onClick={() => setComposerOpen(false)}
                  >
                    <X size={ICON_SIZE.sm} />
                  </button>
                </div>
                <Show when={hasTeam()}>
                  <label class="swarm-field">
                    <span>{t.memberName}</span>
                    <input
                      required
                      value={name()}
                      maxLength={64}
                      placeholder={t.namePlaceholder}
                      onInput={(event) => setName(event.currentTarget.value)}
                    />
                  </label>
                </Show>
                <label class="swarm-field">
                  <span>{t.task}</span>
                  <textarea
                    required
                    rows="3"
                    maxLength={16000}
                    placeholder={t.taskPlaceholder}
                    value={task()}
                    onInput={(event) => setTask(event.currentTarget.value)}
                  />
                </label>
                <div class="swarm-compose-footer">
                  <button
                    type="button"
                    class="swarm-btn-ghost"
                    onClick={() => setComposerOpen(false)}
                  >
                    {commonText.cancel}
                  </button>
                  <button type="submit" class="swarm-btn-primary" disabled={!canLaunch()}>
                    <Plus size={ICON_SIZE.sm} />
                    <span>{props.busy || requesting() ? t.busy : hasTeam() ? t.add : t.launch}</span>
                  </button>
                </div>
              </form>
            </Show>

            {/* Dual Tab Switcher */}
            <Show when={hasTeam()}>
              <div class="swarm-tabs-bar">
                <div class="swarm-tabs" role="tablist" aria-label={t.title}>
                  <button
                    type="button"
                    role="tab"
                    class="swarm-tab"
                    classList={{ active: viewTab() === "overview" }}
                    aria-selected={viewTab() === "overview"}
                    onClick={() => setViewTab("overview")}
                  >
                    <Users size={ICON_SIZE.sm} />
                    <span>{t.tabOverview}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    class="swarm-tab"
                    classList={{ active: viewTab() === "feed" }}
                    aria-selected={viewTab() === "feed"}
                    onClick={() => setViewTab("feed")}
                  >
                    <MessageSquare size={ICON_SIZE.sm} />
                    <span>{t.tabFeed}</span>
                    <span class="swarm-tab-badge">{board.messages.length}</span>
                  </button>
                </div>
              </div>
            </Show>

            {/* Main Scrollable Content */}
            <div class="swarm-body">
              <Show when={error()}>
                <p class="swarm-notice error" role="status">
                  {t.refreshError}：{error()}
                </p>
              </Show>
              <Show when={actionError()}>
                <p class="swarm-notice error" role="status">
                  {actionError()}
                </p>
              </Show>

              <Show
                when={loaded()}
                fallback={
                  <Show when={!error()}>
                    <p class="swarm-loading" role="status">
                      {t.loading}
                    </p>
                  </Show>
                }
              >
                <Show
                  when={hasTeam()}
                  fallback={
                    <div class="swarm-empty">
                      <div class="swarm-empty-icon">
                        <Users size={ICON_SIZE.lg} />
                      </div>
                      <h3>{t.empty}</h3>
                      <p>{t.intro}</p>
                      <Show when={!composerOpen()}>
                        <button
                          type="button"
                          class="swarm-btn-primary swarm-empty-cta"
                          onClick={() => setComposerOpen(true)}
                        >
                          <Plus size={ICON_SIZE.sm} />
                          <span>{t.launch}</span>
                        </button>
                      </Show>
                    </div>
                  }
                >
                  {/* TAB 1: Collaboration Overview */}
                  <Show when={viewTab() === "overview"}>
                    <div class="swarm-overview-content">
                      <SwarmScene
                        members={board.members}
                        messages={board.messages}
                        onSelect={setActive}
                        skin={swarmSkin()}
                      />
                      <Show
                        when={board.threads.length > 0}
                        fallback={
                          <section class="swarm-section">
                            <div class="swarm-section-head">
                              <h3>
                                <Users size={ICON_SIZE.sm} />
                                <span>{t.activeMembers}</span>
                              </h3>
                              <span class="swarm-section-count">{activeMembers().length}</span>
                            </div>
                            <Show
                              when={activeMembers().length > 0}
                              fallback={<p class="swarm-muted-note">{t.noActiveMembers}</p>}
                            >
                              <div class="swarm-member-grid">
                                <For each={activeMembers()}>{(entry) => renderMemberCard(entry)}</For>
                              </div>
                            </Show>
                          </section>
                        }
                      >
                        {/* Coordinator & ungrouped active members */}
                        <Show when={threadGroups().ungroupedActive.length > 0}>
                          <section class="swarm-section">
                            <div class="swarm-section-head">
                              <h3>
                                <Users size={ICON_SIZE.sm} />
                                <span>{t.otherActiveMembers}</span>
                              </h3>
                              <span class="swarm-section-count">
                                {threadGroups().ungroupedActive.length}
                              </span>
                            </div>
                            <div class="swarm-member-grid">
                              <For each={threadGroups().ungroupedActive}>
                                {(entry) => renderMemberCard(entry)}
                              </For>
                            </div>
                          </section>
                        </Show>

                        {/* Thread Cards from plan.json */}
                        <section class="swarm-section">
                          <div class="swarm-section-head">
                            <h3>
                              <Layers size={ICON_SIZE.sm} />
                              <span>{t.threadsTitle}</span>
                            </h3>
                            <span class="swarm-section-count">{threadGroups().groups.length}</span>
                          </div>
                          <div class="swarm-thread-list">
                            <For each={threadGroups().groups}>
                              {(group) => (
                                <article
                                  class="swarm-thread-card"
                                  classList={{ muted: group.active.length === 0 }}
                                >
                                  <div class="swarm-thread-header">
                                    <div class="swarm-thread-title-wrap">
                                      <h4>{group.thread.title}</h4>
                                      <Show when={group.thread.goal}>
                                        <p class="swarm-thread-goal">{group.thread.goal}</p>
                                      </Show>
                                    </div>
                                    <div class="swarm-thread-meta">
                                      <Show when={group.active.length > 0}>
                                        <span class="swarm-thread-pill active">
                                          {group.active.length}
                                        </span>
                                      </Show>
                                      <Show when={group.active.length === 0 && group.killedCount > 0}>
                                        <span class="swarm-thread-pill done">
                                          {t.threadDone} {group.killedCount}
                                        </span>
                                      </Show>
                                      <Show when={group.active.length === 0 && group.killedCount === 0}>
                                        <span class="swarm-thread-pill planned">
                                          {t.threadPlanned}
                                        </span>
                                      </Show>
                                    </div>
                                  </div>
                                  <Show when={group.active.length > 0}>
                                    <div class="swarm-thread-members">
                                      <For each={group.active}>
                                        {(entry) => renderMemberCard(entry)}
                                      </For>
                                    </div>
                                  </Show>
                                </article>
                              )}
                            </For>
                          </div>
                        </section>
                      </Show>

                      {/* Bottom Collapsible Accordion for Killed Members */}
                      <Show when={killedMembers().length > 0}>
                        <section class="swarm-killed-accordion">
                          <button
                            type="button"
                            class="swarm-killed-trigger"
                            aria-expanded={showKilled()}
                            onClick={() => setShowKilled((v) => !v)}
                          >
                            <span class="swarm-killed-trigger-left">
                              <Show when={showKilled()} fallback={<ChevronRight size={ICON_SIZE.sm} />}>
                                <ChevronDown size={ICON_SIZE.sm} />
                              </Show>
                              <Archive size={ICON_SIZE.sm} />
                              <span>{t.killedMembers}</span>
                            </span>
                            <span class="swarm-killed-count">{killedMembers().length}</span>
                          </button>
                          <Show when={showKilled()}>
                            <div class="swarm-killed-list">
                              <For each={killedMembers()}>
                                {(entry) => renderMemberCard(entry, true)}
                              </For>
                            </div>
                          </Show>
                        </section>
                      </Show>

                      <p class="swarm-source">{t.source}</p>
                    </div>
                  </Show>

                  {/* TAB 2: Message Board Feed */}
                  <Show when={viewTab() === "feed"}>
                    <div class="swarm-feed-content">
                      <div class="swarm-feed-toolbar">
                        <span class="swarm-feed-summary">
                          {t.totalMessages(board.messages.length)}
                        </span>
                        <button
                          type="button"
                          class="swarm-sort-btn"
                          onClick={() => setNewestFirst((v) => !v)}
                        >
                          <ArrowUpDown size={ICON_SIZE.xs} />
                          <span>{newestFirst() ? t.sortNewest : t.sortOldest}</span>
                        </button>
                      </div>

                      <Show
                        when={sortedMessages().length > 0}
                        fallback={<p class="swarm-muted-note">{t.noMessages}</p>}
                      >
                        <div class="swarm-feed-list">
                          <For each={sortedMessages()}>
                            {(message) => {
                              const long = () => isLongMessage(message.text);
                              const expanded = () => expandedSeqs().has(message.seq);
                              const targetMember = () => findMemberByAgent(message.agent);
                              const displayTime = () => formatMessageTime(message.time);
                              return (
                                <article class="swarm-feed-card">
                                  <div class="swarm-feed-card-head">
                                    <div class="swarm-feed-card-left">
                                      <span class="swarm-seq-badge">#{message.seq}</span>
                                      <Show
                                        when={targetMember()}
                                        fallback={
                                          <span class={`swarm-agent-tag ${agentTone(message.agent)}`}>
                                            {message.agent === "coordinator"
                                              ? t.coordinator
                                              : message.agent}
                                          </span>
                                        }
                                      >
                                        <button
                                          type="button"
                                          class={`swarm-agent-tag clickable ${agentTone(message.agent)}`}
                                          title={t.viewTranscript}
                                          onClick={() => jumpToAgent(message.agent)}
                                        >
                                          {message.agent === "coordinator"
                                            ? t.coordinator
                                            : message.agent}
                                        </button>
                                      </Show>
                                    </div>
                                    <Show when={displayTime()}>
                                      <time
                                        class="swarm-feed-time"
                                        title={message.time ?? undefined}
                                      >
                                        {displayTime()}
                                      </time>
                                    </Show>
                                  </div>
                                  <div
                                    class="swarm-feed-text"
                                    classList={{ clamped: long() && !expanded() }}
                                  >
                                    {renderRichMessageText(
                                      message.text,
                                      jumpToAgent,
                                      (agentName) => !!findMemberByAgent(agentName),
                                    )}
                                  </div>
                                  <Show when={long()}>
                                    <button
                                      type="button"
                                      class="swarm-expand-btn"
                                      onClick={() => toggleExpanded(message.seq)}
                                    >
                                      {expanded() ? commonText.collapse : t.expandMessage}
                                    </button>
                                  </Show>
                                </article>
                              );
                            }}
                          </For>
                        </div>
                      </Show>
                    </div>
                  </Show>
                </Show>
              </Show>
            </div>
          </>
        }
      >
        {(entry) => (
          <section class="swarm-transcript-view" aria-label={t.transcript}>
            <header class="swarm-transcript-header">
              <div class="swarm-transcript-top">
                <button
                  type="button"
                  class="swarm-back"
                  onClick={() => setActive("")}
                >
                  <ArrowLeft size={ICON_SIZE.sm} />
                  <span>{t.back}</span>
                </button>
                <Show when={entry().status === "running"}>
                  <button
                    type="button"
                    class="swarm-card-stop large"
                    disabled={!!stopping()}
                    onClick={() => void stop(entry())}
                  >
                    <Square size={ICON_SIZE.xs} />
                    <span>{t.stop}</span>
                  </button>
                </Show>
              </div>
              <div class="swarm-transcript-meta">
                <div class="swarm-transcript-identity">
                  <span class={`swarm-dot ${resolveDisplayStatus(entry())}`} aria-hidden="true" />
                  <h3>{memberName(entry())}</h3>
                  <span class={`swarm-status-pill ${resolveDisplayStatus(entry())}`}>
                    {statusLabel(resolveDisplayStatus(entry()), allWorkersEndedAndCoordIdle())}
                  </span>
                </div>
                <Show when={entry().model}>
                  {(model) => (
                    <span class="swarm-model-pill" title={model()}>
                      <Cpu size={ICON_SIZE.xs} />
                      <span>{model()}</span>
                    </span>
                  )}
                </Show>
              </div>
              <Show when={displayMemberBrief(entry())}>
                {(brief) => <p class="swarm-transcript-brief">{brief()}</p>}
              </Show>
            </header>

            <div class="swarm-body swarm-transcript-body">
              <Show when={actionError()}>
                <p class="swarm-notice error" role="status">
                  {actionError()}
                </p>
              </Show>
              <Show when={transcriptError()}>
                <p class="swarm-notice error" role="status">
                  {t.transcriptError}：{transcriptError()}
                </p>
              </Show>
              <Show
                when={transcript()}
                fallback={
                  <Show when={!transcriptError()}>
                    <p class="swarm-loading" role="status">
                      {t.loading}
                    </p>
                  </Show>
                }
              >
                <Show
                  when={transcript()!.length > 0}
                  fallback={<p class="swarm-muted-note">{t.noTranscript}</p>}
                >
                  <div class="swarm-transcript-list">
                    <For each={transcript()}>
                      {(message) => (
                        <article class={`swarm-entry-card ${message.role}`}>
                          <div class="swarm-entry-head">
                            <span class={`swarm-entry-role ${message.role}`}>
                              {t[message.role]}
                            </span>
                          </div>
                          <p class="swarm-entry-text">{message.text}</p>
                        </article>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
            </div>
          </section>
        )}
      </Show>
    </aside>
  );
}
