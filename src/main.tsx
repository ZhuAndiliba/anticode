import { Channel, invoke } from "@tauri-apps/api/core";
import { ArrowDownLeft, ArrowRight, ArrowUp, ChevronDown, ChevronRight, CircleHelp, Files, Folder, FolderPlus, Globe2, LayoutGrid, Plus, RefreshCw, Server, Sparkles, Terminal, Unplug, X } from "lucide-solid";
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import ProjectFiles from "./project-files";
import "./style.css";
import { SwarmBoard } from "./SwarmBoard";
import { editorText, swarm } from "./locales/zh-CN";

type Host = { alias: string; hostname: string; user: string; port: number };
type Phase = "offline" | "connecting" | "starting" | "signIn" | "authorizing" | "online";
type Model = { id: string; label: string };
type Message = { role: "you" | "assistant"; text: string };
type Chat = { messages: Message[]; pending?: boolean; error?: string };

const labels: Record<Phase, string> = { offline: "Disconnected", connecting: "Connecting", starting: "Starting", signIn: "Sign-in required", authorizing: "Signing in", online: "Connected" };
const basename = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

function App() {
  const [hosts, setHosts] = createSignal<Host[]>([]);
  const [projects, setProjects] = createSignal<Record<string, string[]>>({});
  const [selectedHost, selectHost] = createSignal("");
  const [selectedPath, selectPath] = createSignal("");
  const [collapsed, setCollapsed] = createStore<Record<string, boolean>>({});
  const [sessions, setSessions] = createStore<Record<string, { phase: Phase; filesReady?: boolean; models?: Model[]; model?: string; error?: string }>>({});
  const [chats, setChats] = createStore<Record<string, Chat>>({});
  const [adding, setAdding] = createSignal("");
  const [newPath, setNewPath] = createSignal("");
  const [projectError, setProjectError] = createSignal("");
  const [addingBusy, setAddingBusy] = createSignal(false);
  const [importError, setImportError] = createSignal("");
  const [callback, setCallback] = createSignal("");
  const [drafts, setDrafts] = createStore<Record<string, string>>({});
  const [boardOpen, setBoardOpen] = createSignal(false);
  const [workbenches, setWorkbenches] = createSignal<{ host: string; project: string }[]>([]);
  const [filesVisible, showFiles] = createSignal(false);
  let messageList: HTMLDivElement | undefined;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const epochs = new Map<string, number>();
  const current = createMemo(() => hosts().find((host) => host.alias === selectedHost()));
  const session = () => sessions[selectedHost()] ?? { phase: "offline" as Phase };
  const chatKey = () => JSON.stringify([selectedHost(), selectedPath()]);
  const chat = () => chats[chatKey()];
  const ready = () => session().phase === "online" && !!session().model && !!selectedPath();
  const canBrowse = () => !!selectedPath() && (session().phase === "online" || !!session().filesReady);

  function toggleFiles() {
    if (!filesVisible() && !workbenches().some((item) => item.host === selectedHost() && item.project === selectedPath())) {
      setWorkbenches((items) => [...items, { host: selectedHost(), project: selectedPath() }]);
    }
    if (!filesVisible()) setBoardOpen(false);
    showFiles(!filesVisible());
  }

  function toggleBoard() {
    if (!boardOpen()) showFiles(false);
    setBoardOpen(!boardOpen());
  }

  async function refresh() {
    setImportError("");
    try {
      const result = await invoke<{ hosts: Host[]; projects: Record<string, string[]>; invalidated: string[] }>("sidebar");
      for (const alias of result.invalidated) {
        finishDisconnect(alias);
        if (selectedHost() === alias) setCallback("");
      }
      setHosts(result.hosts); setProjects(result.projects);
      if (!result.hosts.some((host) => host.alias === selectedHost())) {
        const alias = result.hosts[0]?.alias ?? "";
        open(alias, result.projects[alias]?.[0] ?? "");
      }
    } catch (error) { setImportError(String(error)); }
  }
  onMount(refresh);
  onCleanup(() => timers.forEach(clearTimeout));

  function open(alias: string, path = "") {
    if (alias !== selectedHost() || path !== selectedPath()) showFiles(false);
    selectHost(alias); selectPath(path); setCallback("");
  }

  function clearPoll(host: string) {
    clearTimeout(timers.get(host));
    timers.delete(host);
  }

  function finishDisconnect(host: string) {
    clearPoll(host);
    epochs.set(host, (epochs.get(host) ?? 0) + 1);
    setSessions(host, { phase: "offline", filesReady: false, models: undefined, model: undefined, error: undefined });
    for (const path of projects()[host] ?? []) setChats(JSON.stringify([host, path]), { messages: [], pending: false, error: undefined });
  }

  async function poll(host: string, epoch: number, attempt = 0) {
    if (epochs.get(host) !== epoch) return;
    try {
      const { phase, filesReady } = await invoke<{ phase: Phase; filesReady: boolean }>("host_status", { host });
      if (epochs.get(host) !== epoch) return;
      setSessions(host, { phase, filesReady });
      if (phase === "online") {
        const models = await invoke<Model[]>("model_catalog", { host });
        if (epochs.get(host) === epoch) setSessions(host, { models, model: models[0]?.id, error: undefined });
      } else if (phase !== "signIn" && attempt < 12) {
        timers.set(host, setTimeout(() => void poll(host, epoch, attempt + 1), 1100));
      } else if (phase !== "signIn") {
        setSessions(host, { phase: phase === "authorizing" ? "signIn" : phase, error: "The remote language server did not become ready. Check the sign-in or reconnect." });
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
      setSessions(host, { phase: "offline", filesReady: false, models: undefined, model: undefined, error: undefined });
      for (const path of projects()[host] ?? []) setChats(JSON.stringify([host, path]), { messages: [], pending: false, error: undefined });
    } catch (error) { setSessions(host, "error", String(error)); }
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

  function showAdd(host: string) {
    setAdding(host); setNewPath(""); setProjectError("");
  }

  async function addProject(event: SubmitEvent) {
    event.preventDefault();
    const host = adding();
    const path = newPath().trim();
    setAddingBusy(true); setProjectError("");
    try {
      await invoke("add_project", { host, path });
      await refresh();
      setCollapsed(host, false);
      open(host, path); setAdding("");
    } catch (error) { setProjectError(String(error)); }
    finally { setAddingBusy(false); }
  }

  function scroll() {
    requestAnimationFrame(() => messageList?.scrollTo({ top: messageList.scrollHeight }));
  }

  async function send(override?: string): Promise<boolean> {
    const key = chatKey();
    const text = override ?? drafts[key]?.trim();
    const model = session().model;
    if (!text || !model || !ready() || chat()?.pending) return false;
    const host = selectedHost();
    const epoch = epochs.get(host);
    const messages = [...(chat()?.messages ?? []), { role: "you" as const, text }, { role: "assistant" as const, text: "" }];
    setChats(key, { messages, error: undefined, pending: true });
    if (!override) setDrafts(key, "");
    scroll();
    const channel = new Channel<{ type: "reply"; text: string }>();
    channel.onmessage = (event) => {
      if (epochs.get(host) === epoch) {
        setChats(key, "messages", messages.length - 1, "text", event.text);
        if (chatKey() === key) scroll();
      }
    };
    try {
      await invoke("send_message", { host, project: selectedPath(), model, text, onUpdate: channel });
      return true;
    } catch (error) {
      if (epochs.get(host) === epoch) setChats(key, "error", String(error));
      return false;
    } finally {
      if (epochs.get(host) === epoch) setChats(key, "pending", false);
      if (chatKey() === key) scroll();
    }
  }

  return (
    <div class="shell">
      <aside class="rail">
        <div class="brand"><div class="logo"><Sparkles size={20} /></div><div><strong>Antigravity</strong><span>DESKTOP</span></div></div>
        <div class="rail-head"><span>SSH HOSTS</span><button class="icon" title="Reload SSH config" aria-label="Reload SSH config" onClick={refresh}><RefreshCw size={15} /></button></div>
        <div class="host-list">
          <Show when={!importError()} fallback={<p class="rail-note">{importError()}</p>}>
            <Show when={hosts().length} fallback={<p class="rail-note">Add a named <code>Host</code> to <code>~/.ssh/config</code>, then reload this list.</p>}>
              <For each={hosts()}>{(host) => (
                <div class="host-group">
                  <div class="host-row" classList={{ chosen: selectedHost() === host.alias && !selectedPath() }}>
                    <button class="icon caret" aria-label={collapsed[host.alias] ? "Expand host" : "Collapse host"} onClick={() => setCollapsed(host.alias, !collapsed[host.alias])}>
                      <Show when={collapsed[host.alias]} fallback={<ChevronDown size={14} />}><ChevronRight size={14} /></Show>
                    </button>
                    <button class="host-name" onClick={() => open(host.alias)}><Server size={17} /><span>{host.alias}</span><i class={sessions[host.alias]?.phase ?? "offline"} /></button>
                    <button class="icon" title="Add project folder" aria-label={"Add project to " + host.alias} onClick={() => showAdd(host.alias)}><Plus size={16} /></button>
                  </div>
                  <Show when={!collapsed[host.alias]}>
                    <div class="branches">
                      <For each={projects()[host.alias] ?? []}>{(path) => (
                        <button class="project" classList={{ active: selectedHost() === host.alias && selectedPath() === path }} title={path} onClick={() => open(host.alias, path)}><Folder size={17} /><span>{basename(path)}</span></button>
                      )}</For>
                      <Show when={!(projects()[host.alias]?.length)}><button class="project add" onClick={() => showAdd(host.alias)}><FolderPlus size={16} /> Add project folder</button></Show>
                    </div>
                  </Show>
                </div>
              )}</For>
            </Show>
          </Show>
        </div>
        <div class="rail-foot"><Terminal size={15} /><span>~/.ssh/config</span><span class="version">v0.1</span></div>
      </aside>
      <main>
        <header class="topbar">
          <div class="breadcrumbs"><Globe2 size={17} /><span>{current()?.alias ?? "Workspace"}</span><Show when={selectedPath()}><ChevronRight size={14} /><strong>{basename(selectedPath())}</strong></Show></div>
          <Show when={current()}><div class="connection"><Show when={canBrowse()}><button class="icon" title={filesVisible() ? editorText.hide : editorText.reveal} aria-label={filesVisible() ? editorText.hide : editorText.reveal} aria-pressed={filesVisible()} onClick={toggleFiles}><Files size={17} /></button></Show><i class={filesVisible() && canBrowse() ? "online" : session().phase} />{filesVisible() && canBrowse() ? editorText.filesReady : labels[session().phase]}<Show when={session().phase !== "offline" && session().phase !== "connecting"}><button class="icon" title="Disconnect host" aria-label="Disconnect host" onClick={() => disconnect(selectedHost())}><Unplug size={16} /></button></Show></div></Show>
        </header>
        <div class="project-workspace" classList={{ "files-visible": filesVisible() && canBrowse() }}>
          <For each={workbenches()}>{(item) => <ProjectFiles host={item.host} project={item.project}
            connected={sessions[item.host]?.phase === "online" || !!sessions[item.host]?.filesReady}
            visible={filesVisible() && selectedHost() === item.host && selectedPath() === item.project} />}</For>
        <Show when={current()} fallback={<div class="empty"><div class="emblem"><Terminal size={29} /></div><h1>Your remote workspaces</h1><p>Add a named SSH host to get started.</p></div>}>
          <Show when={session().phase === "online" && selectedPath()} fallback={<Show when={!(filesVisible() && canBrowse())} fallback={<div class="remote-chat-pending"><Sparkles size={19} /><p>{editorText.chatPending}</p></div>}>
            <div class="empty">
              <div class="emblem"><Show when={session().phase === "online"} fallback={<Server size={28} />}><Folder size={28} /></Show></div>
              <div class="eyebrow">REMOTE WORKSPACE</div>
              <h1>{session().phase === "signIn" || session().phase === "authorizing" ? "Sign in to Antigravity" : session().phase === "online" ? "Choose a project folder" : current()?.alias}</h1>
              <p class="endpoint">{current()?.user}@{current()?.hostname}:{current()?.port}</p>
              <SwitchPhase phase={session().phase}
                connect={() => connect(selectedHost())}
                add={() => showAdd(selectedHost())}
                open={() => login("open_login")}
                submit={() => login("submit_login")}
                callback={callback()} setCallback={setCallback}
              />
              <Show when={session().error}><div class="notice error">{session().error}</div></Show>
            </div>
          </Show>}>
            <div class="project-content" classList={{ "swarm-open": boardOpen() }}>
            <div class="project-chat">
            <div class="chat-header"><div><span class="eyebrow">ANTIGRAVITY AGENT</span><h1>Chat</h1></div><div class="project-tools"><div class="path"><Folder size={15} /><span title={selectedPath()}>{selectedPath()}</span></div><button type="button" class="swarm-toggle" aria-pressed={boardOpen()} title={boardOpen() ? swarm.close : swarm.open} onClick={toggleBoard}><LayoutGrid size={15} />{swarm.title}</button></div></div>
            <div class="conversation" ref={messageList}>
              <Show when={chat()?.messages.length} fallback={
                <div class="chat-empty"><div class="emblem"><Sparkles size={28} /></div><h2>What are we working on?</h2><p>Ask about <strong>{basename(selectedPath())}</strong> or start with one of these prompts.</p>
                  <div class="prompts"><For each={["Summarize this project", "Explain how this code is organized"]}>{(prompt) => <button onClick={() => setDrafts(chatKey(), prompt)}><ArrowDownLeft size={15} />{prompt}</button>}</For></div>
                </div>
              }>
                <For each={chat()?.messages}>{(message, index) => (
                  <Show when={message.text || chat()?.pending && index() === (chat()?.messages.length ?? 0) - 1}>
                    <article class="message"><div class={"avatar " + message.role}>{message.role === "assistant" ? <Sparkles size={16} /> : "Y"}</div><div class="message-body"><strong>{message.role === "assistant" ? "Antigravity" : "You"}</strong><p>{message.text || "Thinking…"}</p></div></article>
                  </Show>
                )}</For>
              </Show>
              <Show when={chat()?.error || session().error}><div class="notice error">{chat()?.error ?? session().error}</div></Show>
            </div>
            <div class="compose-wrap"><form class="composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
              <textarea aria-label="Chat message" placeholder="Ask Antigravity about this project…" value={drafts[chatKey()] ?? ""} onInput={(event) => setDrafts(chatKey(), event.currentTarget.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void send(); } }} />
              <div class="compose-bar"><label><Sparkles size={15} /><select aria-label="Chat model" value={session().model ?? ""} onChange={(event) => setSessions(selectedHost(), "model", event.currentTarget.value)}>
                <Show when={!session().models?.length}><option value="">Loading models…</option></Show>
                <For each={session().models}>{(model) => <option value={model.id}>{model.label}</option>}</For>
              </select></label><button class="send" title="Send message" aria-label="Send message" disabled={!ready() || !drafts[chatKey()]?.trim() || chat()?.pending}><ArrowUp size={19} /></button></div>
            </form><div class="compose-foot">Connected through SSH <span /> {current()?.alias} <span /> Enter to send</div></div>
            </div>
            <Show when={boardOpen() && chatKey()} keyed>
              <SwarmBoard host={selectedHost()} project={selectedPath()} ready={ready()} busy={!!chat()?.pending}
                onLaunch={(prompt) => send(`/swarm ${prompt}`)} onClose={() => setBoardOpen(false)} />
            </Show>
            </div>
          </Show>
        </Show>
        </div>
      </main>
      <Show when={adding()}>
        <div class="overlay"><form class="dialog" role="dialog" aria-modal="true" aria-labelledby="add-title" onSubmit={addProject}>
          <div class="dialog-top"><div class="emblem"><FolderPlus size={22} /></div><button class="icon" type="button" title="Close" aria-label="Close" onClick={() => setAdding("")}><X size={19} /></button></div>
          <h2 id="add-title">Add project folder</h2><p>Choose an absolute path on <strong>{adding()}</strong>.</p>
          <label for="remote-path">Remote path</label><input id="remote-path" autofocus placeholder="/home/user/projects/my-app" value={newPath()} onInput={(event) => setNewPath(event.currentTarget.value)} />
          <Show when={projectError()}><div class="notice error">{projectError()}</div></Show>
          <div class="dialog-buttons"><button type="button" class="secondary" onClick={() => setAdding("")}>Cancel</button><button class="primary" disabled={addingBusy() || !newPath().trim()}>Add folder</button></div>
        </form></div>
      </Show>
    </div>
  );
}

function SwitchPhase(props: { phase: Phase; connect: () => unknown; add: () => unknown; open: () => unknown; submit: () => unknown; callback: string; setCallback: (value: string) => unknown }) {
  return <>
    <Show when={props.phase === "offline"}><p>Connect over SSH to start the official language server on this host.</p><button class="primary" onClick={props.connect}>Connect to host <ArrowRight size={16} /></button></Show>
    <Show when={props.phase === "connecting" || props.phase === "starting"}><p>The first connection downloads and verifies the official language server on the host.</p><div class="progress"><i class="connecting" /> {labels[props.phase]}…</div></Show>
    <Show when={props.phase === "online"}><p>Projects are folders on the remote machine. Select one in the sidebar to start chatting.</p><button class="primary" onClick={props.add}><FolderPlus size={17} /> Add project folder</button></Show>
    <Show when={props.phase === "signIn" || props.phase === "authorizing"}>
      <form class="login" onSubmit={(event) => { event.preventDefault(); void props.submit(); }}>
        <p>Sign in in your browser. If the localhost page fails to load, copy its full URL from the address bar and paste it here.</p>
        <button type="button" class="secondary" onClick={props.open}>Open Google sign-in <ArrowRight size={15} /></button>
        <label for="oauth">Callback URL</label><input id="oauth" type="password" autocomplete="off" spellcheck={false} placeholder="http://localhost:…/auth/callback?…" value={props.callback} onInput={(event) => props.setCallback(event.currentTarget.value)} />
        <button class="primary" disabled={!props.callback.trim() || props.phase === "authorizing"}>{props.phase === "authorizing" ? "Signing in…" : "Complete sign-in"}</button>
        <span class="auth-note"><CircleHelp size={14} /> Sign-in tokens stay on this SSH host.</span>
      </form>
    </Show>
  </>;
}

render(() => <App />, document.getElementById("root")!);
