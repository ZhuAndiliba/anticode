import { Channel, invoke } from "@tauri-apps/api/core";
import { ArrowRight, ArrowUp, Bot, Check, ChevronDown, ChevronRight, CircleHelp, FileDiff, Folder, FolderPlus, Layers3, LockKeyhole, MessageSquare, PanelRightClose, PanelRightOpen, Plus, RefreshCw, Search, Server, Sparkles, Terminal, Unplug, X } from "lucide-solid";
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import "./style.css";

type Host = { alias: string; hostname: string; user: string; port: number };
type Phase = "offline" | "connecting" | "starting" | "signIn" | "authorizing" | "online";
type Model = { id: string; label: string };
type Message = { role: "you" | "assistant"; text: string };
type Chat = { messages: Message[]; pending?: boolean; error?: string };

const labels: Record<Phase, string> = { offline: "Disconnected", connecting: "Connecting", starting: "Starting", signIn: "Sign-in required", authorizing: "Signing in", online: "Connected" };
const basename = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

function OrbitMark() {
  return <svg class="orbit-mark" viewBox="0 0 32 32" fill="none" aria-hidden="true"><ellipse cx="16" cy="16" rx="8" ry="16" transform="rotate(43 16 16)" /><ellipse cx="16" cy="16" rx="8" ry="16" transform="rotate(43 16 16) translate(0 -5)" /></svg>;
}

function App() {
  const [hosts, setHosts] = createSignal<Host[]>([]);
  const [projects, setProjects] = createSignal<Record<string, string[]>>({});
  const [selectedHost, selectHost] = createSignal("");
  const [selectedPath, selectPath] = createSignal("");
  const [collapsed, setCollapsed] = createStore<Record<string, boolean>>({});
  const [sessions, setSessions] = createStore<Record<string, { phase: Phase; models?: Model[]; model?: string; error?: string }>>({});
  const [chats, setChats] = createStore<Record<string, Chat>>({});
  const [adding, setAdding] = createSignal("");
  const [newPath, setNewPath] = createSignal("");
  const [projectError, setProjectError] = createSignal("");
  const [addingBusy, setAddingBusy] = createSignal(false);
  const [importError, setImportError] = createSignal("");
  const [callback, setCallback] = createSignal("");
  const [drafts, setDrafts] = createStore<Record<string, string>>({});
  const [query, setQuery] = createSignal("");
  const [tab, setTab] = createSignal("Conversation");
  const [inspector, setInspector] = createSignal(true);
  const matches = (value: string) => value.toLowerCase().includes(query().trim().toLowerCase());
  const visibleHosts = createMemo(() => hosts().filter((host) => matches(host.alias) || (projects()[host.alias] ?? []).some(matches)));
  const recent = createMemo(() => Object.entries(chats).filter(([, value]) => value.messages.length).map(([key, value]) => {
    const [host, path] = JSON.parse(key) as [string, string];
    return { host, path, title: value.messages[0].text, pending: value.pending };
  }).reverse().filter((item) => matches(item.title) || matches(item.host) || matches(item.path)));
  let messageList: HTMLDivElement | undefined;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const epochs = new Map<string, number>();
  const current = createMemo(() => hosts().find((host) => host.alias === selectedHost()));
  const session = () => sessions[selectedHost()] ?? { phase: "offline" as Phase };
  const chatKey = () => JSON.stringify([selectedHost(), selectedPath()]);
  const chat = () => chats[chatKey()];
  const ready = () => session().phase === "online" && !!session().model && !!selectedPath();

  async function refresh() {
    setImportError("");
    try {
      const result = await invoke<{ hosts: Host[]; projects: Record<string, string[]> }>("sidebar");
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
    selectHost(alias); selectPath(path); setCallback(""); setTab("Conversation");
  }

  function clearPoll(host: string) {
    clearTimeout(timers.get(host));
    timers.delete(host);
  }

  async function poll(host: string, epoch: number, attempt = 0) {
    if (epochs.get(host) !== epoch) return;
    try {
      const { phase } = await invoke<{ phase: Phase }>("host_status", { host });
      if (epochs.get(host) !== epoch) return;
      setSessions(host, "phase", phase);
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
    setSessions(host, { phase: "connecting", error: undefined, models: undefined, model: undefined });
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
      setSessions(host, { phase: "offline", models: undefined, model: undefined, error: undefined });
      for (const path of projects()[host] ?? []) setChats(JSON.stringify([host, path]), { messages: [], pending: false, error: undefined });
    } catch (error) { setSessions(host, "error", String(error)); }
  }

  async function login(action: "open_login" | "submit_login") {
    const host = selectedHost();
    setSessions(host, "error", undefined);
    try {
      await invoke(action, action === "submit_login" ? { host, callback: callback() } : { host });
      if (action === "submit_login") {
        if (selectedHost() === host) setCallback("");
        await poll(host, epochs.get(host)!);
      }
    } catch (error) { setSessions(host, "error", String(error)); }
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

  async function send() {
    const key = chatKey();
    const text = drafts[key]?.trim();
    const model = session().model;
    if (!text || !model || !ready() || chat()?.pending) return;
    const host = selectedHost();
    const epoch = epochs.get(host);
    const messages = [...(chat()?.messages ?? []), { role: "you" as const, text }, { role: "assistant" as const, text: "" }];
    setChats(key, { messages, error: undefined, pending: true });
    setDrafts(key, "");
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
    } catch (error) {
      if (epochs.get(host) === epoch) setChats(key, "error", String(error));
    } finally {
      if (epochs.get(host) === epoch) setChats(key, "pending", false);
      if (chatKey() === key) scroll();
    }
  }

  return (
    <div class="shell">
      <aside class="rail">
        <div class="brand"><OrbitMark /><strong>Antigravity</strong><span class="studio-badge">STUDIO</span></div>
        <div class="search-box"><Search size={15} /><input aria-label="Search projects and conversations" placeholder="Search workspaces…" value={query()} onInput={(event) => setQuery(event.currentTarget.value)} /><Show when={query()}><button class="icon" aria-label="Clear search" onClick={() => setQuery("")}><X size={13} /></button></Show></div>
        <div class="rail-head"><span>Projects</span><div class="rail-actions"><span class="count">{hosts().length}</span><button class="icon" title="Reload SSH config" aria-label="Reload SSH config" onClick={refresh}><RefreshCw size={14} /></button></div></div>
        <div class="host-list">
          <Show when={!importError()} fallback={<p class="rail-note">{importError()}</p>}>
            <Show when={hosts().length} fallback={<p class="rail-note">Add a named <code>Host</code> to <code>~/.ssh/config</code>, then reload this list.</p>}>
              <For each={visibleHosts()}>{(host) => (
                <div class="host-group">
                  <div class="host-row" classList={{ chosen: selectedHost() === host.alias && !selectedPath() }}>
                    <button class="icon caret" aria-label={(collapsed[host.alias] ? "Expand " : "Collapse ") + host.alias} aria-expanded={!collapsed[host.alias]} onClick={() => setCollapsed(host.alias, !collapsed[host.alias])}>
                      <Show when={collapsed[host.alias]} fallback={<ChevronDown size={14} />}><ChevronRight size={14} /></Show>
                    </button>
                    <button class="host-name" onClick={() => open(host.alias)}><i class={sessions[host.alias]?.phase ?? "offline"} /><span>{host.alias}</span><span class="ssh-badge">SSH</span></button>
                    <button class="icon" title="Add project folder" aria-label={"Add project to " + host.alias} onClick={() => showAdd(host.alias)}><Plus size={16} /></button>
                  </div>
                  <Show when={!collapsed[host.alias] || query().trim()}>
                    <div class="branches">
                      <For each={(projects()[host.alias] ?? []).filter((path) => matches(host.alias) || matches(path))}>{(path) => (
                        <button class="project" classList={{ active: selectedHost() === host.alias && selectedPath() === path }} aria-current={selectedHost() === host.alias && selectedPath() === path ? "page" : undefined} title={path} onClick={() => open(host.alias, path)}><Folder size={16} /><span>{basename(path)}</span></button>
                      )}</For>
                      <Show when={!(projects()[host.alias]?.length)}><button class="project add" onClick={() => showAdd(host.alias)}><FolderPlus size={16} /> Add project folder</button></Show>
                    </div>
                  </Show>
                </div>
              )}</For>
              <Show when={!visibleHosts().length}><p class="rail-note">No matching projects.</p></Show>
            </Show>
          </Show>
        </div>
        <div class="recent-section"><div class="rail-head"><span>Conversations</span><span class="count">{recent().length}</span></div>
          <div class="recent-list"><For each={recent()} fallback={<p class="rail-note">{query() ? "No matching conversations." : "Your project conversations will appear here."}</p>}>{(item) => <button class="recent-chat" classList={{ active: selectedHost() === item.host && selectedPath() === item.path }} title={item.title} onClick={() => open(item.host, item.path)}><MessageSquare size={15} /><span>{item.title}</span><Show when={item.pending}><i class="connecting" /></Show></button>}</For></div>
          <div class="session-note">Conversations stay in this app session.</div>
        </div>
        <div class="rail-foot"><div class="local-avatar"><Terminal size={17} /></div><div><strong>SSH workspaces</strong><span>Local to this device</span></div><span class="version">v0.1</span></div>
      </aside>
      <div class="workspace" classList={{ "inspector-hidden": !inspector() }}>
      <main>
        <header class="topbar">
          <div class="breadcrumbs"><span>{current()?.alias ?? "Workspace"}</span><Show when={selectedPath()}><span class="slash">/</span><strong>{basename(selectedPath())}</strong></Show></div>
          <div class="topbar-actions"><Show when={current()}><div class="connection"><i class={session().phase} />{labels[session().phase]}<Show when={session().phase !== "offline" && session().phase !== "connecting"}><button class="icon" title="Disconnect host" aria-label="Disconnect host" onClick={() => disconnect(selectedHost())}><Unplug size={15} /></button></Show></div></Show><button class="icon inspector-toggle" title={inspector() ? "Hide workspace details" : "Show workspace details"} aria-label={inspector() ? "Hide workspace details" : "Show workspace details"} aria-expanded={inspector()} onClick={() => setInspector(!inspector())}>{inspector() ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}</button></div>
        </header>
        <nav class="workspace-tabs" aria-label="Workspace views"><For each={[{ name: "Conversation", icon: MessageSquare }, { name: "Swarm", icon: Layers3 }, { name: "Changes", icon: FileDiff }, { name: "Terminal", icon: Terminal }]}>{(item) => <button classList={{ selected: tab() === item.name }} aria-current={tab() === item.name ? "page" : undefined} onClick={() => setTab(item.name)}><item.icon size={14} />{item.name}<Show when={item.name !== "Conversation"}><span class="soon-dot" title="Preview" /></Show></button>}</For></nav>
        <Show when={tab() === "Conversation"} fallback={<div class="feature-placeholder"><div class="emblem">{tab() === "Swarm" ? <Layers3 size={27} /> : tab() === "Changes" ? <FileDiff size={27} /> : <Terminal size={27} />}</div><span class="eyebrow">WORKSPACE PREVIEW</span><h1>{tab() === "Swarm" ? "A team, in one place" : tab() === "Changes" ? "Every change, in view" : "Your remote terminal"}</h1><p>{tab() === "Swarm" ? "Multi-agent orchestration will live here. Swarm management is not connected in this version." : tab() === "Changes" ? "File diffs and reviews will live here. Change tracking is not connected in this version." : "An interactive SSH terminal will live here. Terminal sessions are not available in this version."}</p><button class="secondary" onClick={() => setTab("Conversation")}>Back to conversation <ArrowRight size={15} /></button></div>}>
        <Show when={current()} fallback={<div class="empty"><div class="emblem"><Terminal size={29} /></div><h1>Your remote workspaces</h1><p>Add a named SSH host to get started.</p></div>}>
          <Show when={session().phase === "online" && selectedPath()} fallback={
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
          }>
            <div class="chat-header"><div><span class="eyebrow">PROJECT CONVERSATION</span><h1>{chat()?.messages[0]?.text || "A little space to focus."}</h1><div class="path"><Folder size={13} /><span title={selectedPath()}>{selectedPath()}</span></div></div><span class="agent-badge"><Sparkles size={13} /> Agent</span></div>
            <div class="conversation" ref={messageList}>
              <Show when={chat()?.messages.length} fallback={
                <div class="chat-empty"><OrbitMark /><span class="eyebrow">READY WHEN YOU ARE</span><h2>What are we building?</h2><p>One project. A clear conversation.<br />Start something in <strong>{basename(selectedPath())}</strong>.</p>
                  <div class="prompts"><For each={[{ title: "Explore the project", prompt: "Summarize this project" }, { title: "Understand the code", prompt: "Explain how this code is organized" }]}>{(item) => <button onClick={() => { setDrafts(chatKey(), item.prompt); document.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus(); }}><Folder size={16} /><span>{item.title}<small>{item.prompt}</small></span><ArrowRight size={14} /></button>}</For></div>
                </div>
              }>
                <For each={chat()?.messages}>{(message, index) => (
                  <Show when={message.text || chat()?.pending && index() === (chat()?.messages.length ?? 0) - 1}>
                    <article class={"message " + message.role}><Show when={message.role === "assistant"}><div class="avatar assistant"><OrbitMark /></div></Show><div class="message-body"><strong>{message.role === "assistant" ? "Antigravity" : "You"}</strong><p>{message.text || "Thinking…"}</p></div></article>
                  </Show>
                )}</For>
              </Show>
              <Show when={chat()?.error || session().error}><div class="notice error" role="alert">{chat()?.error ?? session().error}</div></Show>
            </div>
            <div class="compose-wrap"><form class="composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
              <textarea aria-label="Chat message" placeholder="Describe what you’d like to build…" value={drafts[chatKey()] ?? ""} onInput={(event) => setDrafts(chatKey(), event.currentTarget.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void send(); } }} />
              <div class="compose-bar"><div class="compose-controls"><label><Sparkles size={14} /><select aria-label="Chat model" value={session().model ?? ""} onChange={(event) => setSessions(selectedHost(), "model", event.currentTarget.value)}>
                <Show when={!session().models?.length}><option value="">Loading models…</option></Show>
                <For each={session().models}>{(model) => <option value={model.id}>{model.label}</option>}</For>
              </select></label><span class="compose-mode"><Bot size={14} />Agent</span></div><button class="send" title="Send message" aria-label="Send message" disabled={!ready() || !drafts[chatKey()]?.trim() || chat()?.pending}><ArrowUp size={18} /></button></div>
            </form><div class="compose-foot"><span><LockKeyhole size={11} /> SSH encrypted · {current()?.alias}</span><span>{chat()?.pending ? "Antigravity is working…" : "Enter to send · Shift + Enter for a new line"}</span></div></div>
          </Show>
        </Show>
        </Show>
      </main>
      <Show when={inspector()}><aside class="inspector" aria-label="Workspace details"><div class="inspector-heading"><span>Workspace</span><span class="preview-badge">FOCUS</span></div>
        <section class="inspector-section"><h2>Connection</h2><Show when={current()} fallback={<p class="muted">Select an SSH host to see its details.</p>}><div class="host-card"><div class="host-card-icon"><Server size={18} /></div><div><strong>{current()?.alias}</strong><span><i class={session().phase} />{labels[session().phase]}</span></div></div><dl><dt>Host</dt><dd title={current()?.hostname}>{current()?.hostname}</dd><dt>User</dt><dd>{current()?.user}</dd><dt>Port</dt><dd>{current()?.port}</dd></dl></Show></section>
        <section class="inspector-section"><h2>Current project</h2><Show when={selectedPath()} fallback={<p class="muted">Select a project folder from the sidebar.</p>}><div class="detail-project"><Folder size={16} /><strong>{basename(selectedPath())}</strong></div><p class="detail-path">{selectedPath()}</p><span class="privacy-note"><LockKeyhole size={12} /> Files stay on your host</span></Show></section>
        <section class="inspector-section"><h2>Agent activity</h2><div class="activity-row"><span class="activity-icon"><Show when={chat()?.pending} fallback={<Check size={14} />}><span class="spinner" /></Show></span><div><strong>{chat()?.pending ? "Working on your request" : "A clear starting point"}</strong><p>{chat()?.pending ? "The response is streaming into your conversation." : "Agent activity will follow your conversation."}</p></div></div><button class="text-button" onClick={() => setTab("Swarm")}><Layers3 size={13} /> Explore Swarm preview <ArrowRight size={12} /></button></section>
        <section class="inspector-section changes-preview"><h2>File changes <span class="preview-badge">PREVIEW</span></h2><div class="empty-changes"><FileDiff size={22} /><p>Room for what changes.</p><span>Diffs and reviews aren’t connected yet.</span></div><button class="secondary" onClick={() => setTab("Changes")}>View changes preview <ArrowRight size={14} /></button></section>
        <div class="inspector-foot"><OrbitMark /><span>A little less noise.<br /><strong>A little more focus.</strong></span></div>
      </aside></Show>
      </div>
      <Show when={adding()}>
        <dialog class="dialog" ref={(element) => queueMicrotask(() => element.showModal())} aria-labelledby="add-title" onClose={() => setAdding("")} onCancel={() => setAdding("")}><form onSubmit={addProject}>
          <div class="dialog-top"><div class="emblem"><FolderPlus size={22} /></div><button class="icon" type="button" title="Close" aria-label="Close" onClick={() => setAdding("")}><X size={19} /></button></div>
          <h2 id="add-title">Add project folder</h2><p>Choose an absolute path on <strong>{adding()}</strong>.</p>
          <label for="remote-path">Remote path</label><input id="remote-path" autofocus placeholder="/home/user/projects/my-app" value={newPath()} onInput={(event) => setNewPath(event.currentTarget.value)} />
          <Show when={projectError()}><div class="notice error">{projectError()}</div></Show>
          <div class="dialog-buttons"><button type="button" class="secondary" onClick={() => setAdding("")}>Cancel</button><button class="primary" disabled={addingBusy() || !newPath().trim()}>Add folder</button></div>
        </form></dialog>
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
