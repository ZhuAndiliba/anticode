import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, LayoutGrid, MessageSquare, Plus, RefreshCw, Square, Users, X } from "lucide-solid";
import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { swarm as t } from "./locales/zh-CN";
import "./swarm.css";

type Status = "running" | "stopping" | "idle" | "unknown";
type Member = { id: string; name: string | null; status: Status };
type Message = { seq: number; agent: string; text: string };
type Board = { members: Member[]; messages: Message[] };
type Entry = { role: "user" | "agent" | "error"; text: string };

const columns = [
  { label: "running", statuses: ["running", "stopping"] },
  { label: "idle", statuses: ["idle"] },
  { label: "unknown", statuses: ["unknown"] },
] as const;
const memberName = (member: Member) => member.name ?? t.coordinator;

export function SwarmBoard(props: {
  host: string;
  project: string;
  busy: boolean;
  ready: boolean;
  onLaunch: (prompt: string) => Promise<boolean>;
  onClose: () => void;
  embedded?: boolean;
}) {
  const [board, setBoard] = createStore<Board>({ members: [], messages: [] });
  const [loaded, setLoaded] = createSignal(false);
  const [error, setError] = createSignal("");
  const [actionError, setActionError] = createSignal("");
  const [active, setActive] = createSignal("");
  const [transcript, setTranscript] = createSignal<Entry[]>();
  const [transcriptError, setTranscriptError] = createSignal("");
  const [task, setTask] = createSignal("");
  const [name, setName] = createSignal("");
  const [stopping, setStopping] = createSignal("");
  const [requesting, setRequesting] = createSignal(false);
  const [manualRefreshing, setManualRefreshing] = createSignal(false);
  let disposed = false;
  let loading = false;
  let timer: ReturnType<typeof setTimeout>;
  const scope = () => ({ host: props.host, project: props.project });
  const member = () => board.members.find((entry) => entry.id === active());
  const hasTeam = () => board.members.length > 0;
  const canLaunch = () => !!task().trim() && (!hasTeam() || !!name().trim()) && props.ready && !props.busy && !requesting();

  async function refresh(manual = false) {
    if (disposed || loading) return;
    clearTimeout(timer);
    loading = true;
    if (manual) setManualRefreshing(true);
    try {
      const snapshot = await invoke<Board>("swarm_snapshot", scope());
      if (!disposed) {
        setBoard("members", reconcile(snapshot.members));
        setBoard("messages", reconcile(snapshot.messages, { key: "seq" }));
        setLoaded(true);
        setError("");
        if (active() && !snapshot.members.some((entry) => entry.id === active())) setActive("");
      }
    } catch (err) {
      if (!disposed) setError(String(err));
    } finally {
      loading = false;
      if (manual && !disposed) setManualRefreshing(false);
      if (!disposed) timer = setTimeout(() => void refresh(), 3000);
    }
  }

  onMount(() => void refresh());
  onCleanup(() => { disposed = true; clearTimeout(timer); });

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
        if (!closed) { setTranscript(entries); setTranscriptError(""); }
      } catch (err) {
        if (!closed) setTranscriptError(String(err));
      } finally {
        if (!closed) next = setTimeout(() => void update(), 3000);
      }
    }
    void update();
    onCleanup(() => { closed = true; clearTimeout(next); });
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

  return (
    <aside
      class="swarm-panel"
      classList={{ embedded: !!props.embedded }}
      aria-label={t.title}
    >
      <Show
        when={!props.embedded}
        fallback={
          <div class="swarm-toolbar">
            <div class="swarm-toolbar-meta">
              <span class="swarm-live">{t.live}</span>
              <Show when={board.members.length > 0}>
                <span class="swarm-count-pill">{t.team} · {board.members.length}</span>
              </Show>
            </div>
            <button
              type="button"
              class="icon"
              title={t.refresh}
              aria-label={t.refresh}
              onClick={() => void refresh(true)}
            >
              <RefreshCw size={14} classList={{ spin: manualRefreshing() }} />
            </button>
          </div>
        }
      >
        <header class="swarm-header">
          <div class="swarm-heading"><LayoutGrid size={17} /><div><small>{t.subtitle}</small><h2>{t.title}</h2></div></div>
          <div class="swarm-actions">
            <button type="button" class="icon" title={t.refresh} aria-label={t.refresh} onClick={() => void refresh(true)}>
              <RefreshCw size={15} classList={{ spin: manualRefreshing() }} />
            </button>
            <button type="button" class="icon" title={t.close} aria-label={t.close} onClick={props.onClose}><X size={17} /></button>
          </div>
        </header>
      </Show>
      <div class="swarm-body">
        <Show when={error()}><p class="notice error" role="status">{t.refreshError}：{error()}</p></Show>
        <Show when={actionError()}><p class="notice error" role="status">{actionError()}</p></Show>
        <Show when={member()} fallback={
          <>
            <Show when={loaded()} fallback={<Show when={!error()}><p class="swarm-loading" role="status">{t.loading}</p></Show>}>
              <Show when={board.members.length} fallback={
                <div class="swarm-empty">
                  <div class="swarm-empty-icon"><Users size={20} /></div>
                  <h3>{t.empty}</h3>
                  <p>{t.intro}</p>
                </div>
              }>
                <div class="swarm-section-title">
                  <h3>{t.team}</h3>
                  <Show when={!props.embedded} fallback={<span class="swarm-section-count">{board.members.length}</span>}>
                    <span class="swarm-live">{t.live}</span>
                  </Show>
                </div>
                <div class="swarm-columns">
                  <For each={columns}>{(column) => {
                    const members = () => board.members.filter((entry) => column.statuses.some((status) => status === entry.status));
                    return (
                      <section class="swarm-column" aria-label={t[column.label]}>
                        <h4>
                          <span class={`swarm-dot ${column.label}`} />
                          {t[column.label]}
                          <span>{members().length}</span>
                        </h4>
                        <Show when={members().length} fallback={<span class="swarm-column-empty">{t.noMembers}</span>}>
                          <For each={members()}>{(entry) =>
                            <button type="button" class="swarm-card" title={memberName(entry)} onClick={() => setActive(entry.id)}>
                              <strong>{memberName(entry)}</strong>
                              <span>{t[entry.status]}</span>
                            </button>
                          }</For>
                        </Show>
                      </section>
                    );
                  }}</For>
                </div>
                <section class="swarm-messages">
                  <div class="swarm-section-title">
                    <h3><MessageSquare size={14} />{t.messages}</h3>
                    <span class="swarm-section-count">{board.messages.length}</span>
                  </div>
                  <Show when={board.messages.length} fallback={<p class="swarm-muted-note">{t.noMessages}</p>}>
                    <For each={board.messages}>{(message) =>
                      <article class="swarm-message">
                        <div>
                          <strong>{message.agent === "coordinator" ? t.coordinator : message.agent}</strong>
                          <span>#{message.seq}</span>
                        </div>
                        <p>{message.text}</p>
                      </article>
                    }</For>
                  </Show>
                </section>
              </Show>
            </Show>
            <p class="swarm-source">{t.source}</p>
          </>
        }>{(entry) =>
          <section class="swarm-transcript" aria-label={t.transcript}>
            <button type="button" class="swarm-back" onClick={() => setActive("")}><ArrowLeft size={14} />{t.back}</button>
            <div class="swarm-section-title">
              <div><small>{t.transcript}</small><h3>{memberName(entry())}</h3></div>
              <Show when={entry().status === "running"}>
                <button type="button" class="secondary swarm-stop" disabled={!!stopping()} onClick={() => void stop(entry())}><Square size={12} />{t.stop}</button>
              </Show>
            </div>
            <p class="swarm-member-status"><span class={`swarm-dot ${entry().status}`} />{t[entry().status]}</p>
            <Show when={transcriptError()}><p class="notice error" role="status">{t.transcriptError}：{transcriptError()}</p></Show>
            <Show when={transcript()} fallback={<Show when={!transcriptError()}><p class="swarm-loading" role="status">{t.loading}</p></Show>}>
              <Show when={transcript()!.length} fallback={<p class="swarm-muted-note">{t.noTranscript}</p>}>
                <For each={transcript()}>{(message) =>
                  <article class="swarm-message"><strong>{t[message.role]}</strong><p>{message.text}</p></article>
                }</For>
              </Show>
            </Show>
          </section>
        }</Show>
      </div>
      <Show when={!member()}>
        <form class="swarm-compose" onSubmit={launch}>
          <Show when={hasTeam()}>
            <label>{t.memberName}<input required value={name()} maxLength={64} placeholder={t.namePlaceholder} onInput={(event) => setName(event.currentTarget.value)} /></label>
          </Show>
          <label>{t.task}<textarea required rows="2" maxLength={16000} placeholder={t.taskPlaceholder} value={task()} onInput={(event) => setTask(event.currentTarget.value)} /></label>
          <button type="submit" class="primary" disabled={!canLaunch()}><Plus size={14} />{props.busy || requesting() ? t.busy : hasTeam() ? t.add : t.launch}</button>
        </form>
      </Show>
    </aside>
  );
}
