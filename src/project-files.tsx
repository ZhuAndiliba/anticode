import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, File, FileCode, FilePlus, FileText, Folder, FolderOpen, FolderPlus, RefreshCw, Save, Trash2, X } from "lucide-solid";
import type { editor } from "monaco-editor";
import { For, Show, createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { editorText as t } from "./locales/zh-CN";
import "./project-files.css";

type Entry = { name: string; directory: boolean };
type Directory = { entries?: Entry[]; loading?: boolean; error?: string };
type Tab = {
  path: string;
  saved: string;
  model: editor.ITextModel;
  listener: { dispose(): void };
  view?: editor.ICodeEditorViewState | null;
};
type Action = { directory: boolean; path: string; name?: string };
type Props = { host: string; project: string; visible: boolean; connected: boolean };

const editorModule = () => import("./monaco");
const join = (parent: string, name: string) => parent ? parent + "/" + name : name;
const filename = (path: string) => path.split("/").at(-1) ?? path;
const describeError = (message: string, error: unknown) => `${message}：${t.errors[String(error)] ?? String(error)}`;

function FileIcon(props: { name: string }) {
  const code = /\.(tsx?|jsx?|rs|py|go|css|html|sh|json|toml|ya?ml|java|cpp|dart|rb|sql)$/i.test(props.name);
  const text = /\.(mdx?|txt|log|rst)$/i.test(props.name);
  return code ? <FileCode class="code-file" size={15} /> : text ? <FileText class="text-file" size={15} /> : <File size={15} />;
}

export default function ProjectFiles(props: Props) {
  const [dirs, setDirs] = createStore<Record<string, Directory | undefined>>({});
  const [expanded, setExpanded] = createSignal(new Set<string>([""]));
  const [tabs, setTabs] = createSignal<Tab[]>([]);
  const [active, setActive] = createSignal<Tab>();
  const [dirty, setDirty] = createSignal(new Set<Tab>());
  const [busy, setBusy] = createSignal(new Set<string>());
  const [filter, setFilter] = createSignal("");
  const [error, setError] = createSignal("");
  const [action, setAction] = createSignal<Action>();
  const [name, setName] = createSignal("");
  const [actionError, setActionError] = createSignal("");
  const [mutating, setMutating] = createSignal(false);
  const [editorReady, setEditorReady] = createSignal(false);
  const requests = new Map<string, symbol>();
  let container!: HTMLDivElement;
  let instance: editor.IStandaloneCodeEditor | undefined;
  let current: Tab | undefined;
  let alive = true;
  let connection = 0;
  let selectedOpen: string | undefined;
  let focusEditor = false;

  const call = <T,>(cmd: string, args: object) => invoke<T>(cmd, { host: props.host, project: props.project, ...args });
  const directoryAt = (path: string) => dirs["/" + path];
  const children = (path: string) => directoryAt(path)?.entries ?? [];
  const awaiting = (path: string, value: boolean) => setBusy((old) => {
    const next = new Set(old);
    if (value) next.add(path); else next.delete(path);
    return next;
  });

  async function list(path: string) {
    const token = Symbol();
    requests.set(path, token);
    setDirs("/" + path, { entries: directoryAt(path)?.entries, loading: true, error: undefined });
    try {
      const entries = await call<Entry[]>("list_project_dir", { path });
      if (requests.get(path) === token) setDirs("/" + path, { entries, loading: false });
    } catch (err) {
      if (requests.get(path) === token) setDirs("/" + path, { loading: false, error: describeError(t.listError, err) });
    } finally {
      if (requests.get(path) === token) requests.delete(path);
    }
  }

  function refresh() {
    for (const path of expanded()) void list(path);
  }

  createEffect(() => {
    if (props.connected) untrack(() => void list(""));
    else {
      connection++;
      requests.clear();
      setExpanded(new Set([""]));
      untrack(() => { for (const key of Object.keys(dirs)) setDirs(key, undefined); });
    }
  });

  function toggle(path: string, isOpen: boolean) {
    setExpanded((old) => {
      const next = new Set(old);
      if (isOpen) next.delete(path); else next.add(path);
      return next;
    });
    if (!isOpen && !directoryAt(path)?.entries && !directoryAt(path)?.loading) void list(path);
  }

  async function startEditor() {
    const { monaco } = await editorModule();
    if (alive && !instance) {
      instance = monaco.editor.create(container, {
        model: null, theme: "vs-dark", automaticLayout: true, minimap: { enabled: false },
        scrollBeyondLastLine: false, fontSize: 13, tabSize: 2, accessibilitySupport: "auto",
      });
      instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void save());
      setEditorReady(true);
    }
    return monaco;
  }

  createEffect(() => {
    if (!editorReady() || !instance) return;
    const next = active();
    if (current !== next) {
      if (current) current.view = instance.saveViewState();
      instance.setModel(next?.model ?? null);
      if (next?.view) instance.restoreViewState(next.view);
      current = next;
    }
    if (focusEditor && props.visible) {
      focusEditor = false;
      instance.focus();
    }
  });

  function activate(tab: Tab) {
    if (active() === tab && props.visible) instance?.focus();
    else {
      focusEditor = true;
      setActive(tab);
    }
  }

  function updateDirty(tab: Tab) {
    setDirty((old) => {
      const next = new Set(old);
      if (value(tab) !== tab.saved) next.add(tab);
      else next.delete(tab);
      return next;
    });
  }

  // Monaco's TextDefined preference preserves the buffer's EOL and the second argument its BOM.
  const editorTextPreference = 0;
  const value = (tab: Tab) => tab.model.getValue(editorTextPreference, true);

  async function open(path: string) {
    selectedOpen = path;
    const existing = tabs().find((tab) => tab.path === path);
    if (existing) { activate(existing); return; }
    if (busy().has(path)) return;
    awaiting(path, true);
    setError("");
    const generation = connection;
    try {
      const content = await call<string>("read_project_file", { path });
      if (!alive || connection !== generation) return;
      const monaco = await startEditor();
      if (!alive || connection !== generation) return;
      const uri = monaco.Uri.from({ scheme: "ssh", authority: encodeURIComponent(props.host), path: join(props.project, path) });
      const model = monaco.editor.createModel(content, undefined, uri);
      const tab: Tab = { path, model, saved: content, listener: model.onDidChangeContent(() => updateDirty(tab)) };
      setTabs((old) => [...old, tab]);
      if (selectedOpen === path) activate(tab);
    } catch (err) {
      if (alive && connection === generation) setError(describeError(t.openError, err));
    } finally { awaiting(path, false); }
  }

  async function save() {
    const tab = active();
    if (!tab || !props.connected || !dirty().has(tab) || busy().has(tab.path) || mutating()) return;
    const content = value(tab);
    setError("");
    awaiting(tab.path, true);
    try {
      await call("save_project_file", { path: tab.path, content, previous: tab.saved });
      if (!alive) return;
      tab.saved = content;
      updateDirty(tab);
    } catch (err) {
      setError(describeError(t.saveError, err));
    } finally { awaiting(tab.path, false); }
  }

  function disposeTab(tab: Tab) {
    tab.listener.dispose();
    tab.model.dispose();
    setDirty((old) => { const next = new Set(old); next.delete(tab); return next; });
  }

  function close(tab: Tab) {
    if (busy().has(tab.path) || mutating() || dirty().has(tab) && !window.confirm(t.discard(filename(tab.path)))) return;
    const old = tabs();
    const next = old.filter((item) => item !== tab);
    setTabs(next);
    if (active() === tab) setActive(next[Math.min(old.indexOf(tab), next.length - 1)]);
    disposeTab(tab);
  }

  function showAction(next: Action) {
    setName("");
    setActionError("");
    setAction(next);
  }

  async function submitAction(event: SubmitEvent) {
    event.preventDefault();
    const next = action();
    if (!next || mutating()) return;
    const deleting = next.name !== undefined;
    const entryName = deleting ? next.name! : name();
    const target = join(next.path, entryName);
    const affected = (path: string) => path === target || path.startsWith(target + "/");
    if (deleting && [...busy()].some(affected)) return;
    setMutating(true);
    setActionError("");
    try {
      if (deleting) {
        await call("delete_project_entry", { path: target, directory: next.directory });
        const removed = tabs().filter((tab) => affected(tab.path));
        const remaining = tabs().filter((tab) => !affected(tab.path));
        setTabs(remaining);
        if (active() && affected(active()!.path)) setActive(remaining.at(-1));
        removed.forEach(disposeTab);
        for (const key of Object.keys(dirs).filter((key) => affected(key.slice(1)))) {
          requests.delete(key.slice(1));
          setDirs(key, undefined);
        }
        setExpanded((old) => new Set([...old].filter((path) => !affected(path))));
      } else {
        await call("create_project_entry", { path: next.path, name: entryName, directory: next.directory });
        setExpanded((old) => new Set([...old, next.path]));
        if (!next.directory) await open(target);
      }
      setAction(undefined);
      void list(next.path);
    } catch (err) {
      setActionError(describeError(t.actionError, err));
    } finally { setMutating(false); }
  }

  function matches(parent: string, entry: Entry): boolean {
    const query = filter().trim().toLowerCase();
    return !query || entry.name.toLowerCase().includes(query)
      || entry.directory && children(join(parent, entry.name)).some((child) => matches(join(parent, entry.name), child));
  }

  function Rows(props: { path: string; depth: number }) {
    const visible = () => children(props.path).filter((entry) => matches(props.path, entry));
    return <>
      <Show when={directoryAt(props.path)?.error}><div class="remote-tree-note">{directoryAt(props.path)?.error} <button onClick={() => list(props.path)}>{t.retry}</button></div></Show>
      <Show when={directoryAt(props.path)?.loading}><div class="remote-tree-note">{t.loading}</div></Show>
      <Show when={directoryAt(props.path)?.entries && !visible().length}><div class="remote-tree-note">{filter().trim() ? t.noResults : t.emptyDirectory}</div></Show>
      <For each={visible()}>{(entry) => {
        const path = join(props.path, entry.name);
        const isOpen = () => expanded().has(path) || !!filter().trim() && children(path).some((child) => matches(path, child));
        return <>
          <div class="remote-tree-row" classList={{ selected: active()?.path === path }} style={{ "padding-left": `${6 + props.depth * 14}px` }}>
            <button class="remote-entry" title={entry.name} aria-expanded={entry.directory ? isOpen() : undefined}
              onClick={() => entry.directory ? toggle(path, isOpen()) : void open(path)} disabled={!entry.directory && mutating()}>
              <Show when={entry.directory} fallback={<><span class="remote-chevron" /><FileIcon name={entry.name} /></>}>
                {isOpen() ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {isOpen() ? <FolderOpen class="folder-icon" size={15} /> : <Folder class="folder-icon" size={15} />}
              </Show>
              <span class="remote-name">{entry.name}</span>
            </button>
            <div class="remote-row-actions">
              <Show when={entry.directory}>
                <button class="remote-icon" title={t.newFile} aria-label={t.newFile} onClick={() => showAction({ path, directory: false })}><FilePlus size={13} /></button>
                <button class="remote-icon" title={t.newFolder} aria-label={t.newFolder} onClick={() => showAction({ path, directory: true })}><FolderPlus size={13} /></button>
              </Show>
              <button class="remote-icon" title={t.delete} aria-label={t.delete + " " + entry.name} onClick={() => showAction({ path: props.path, directory: entry.directory, name: entry.name })}><Trash2 size={13} /></button>
            </div>
          </div>
          <Show when={entry.directory && isOpen()}><Rows path={path} depth={props.depth + 1} /></Show>
        </>;
      }}</For>
    </>;
  }

  onCleanup(() => {
    alive = false;
    requests.clear();
    instance?.dispose();
    for (const tab of tabs()) { tab.listener.dispose(); tab.model.dispose(); }
  });

  return <div class="remote-workbench" hidden={!props.visible || !props.connected}>
    <aside class="remote-explorer" aria-label={t.explorer}>
      <header class="remote-toolbar">
        <strong>{t.explorer}</strong>
        <button class="remote-icon" title={t.newFile} aria-label={t.newFile} onClick={() => showAction({ path: "", directory: false })}><FilePlus size={15} /></button>
        <button class="remote-icon" title={t.newFolder} aria-label={t.newFolder} onClick={() => showAction({ path: "", directory: true })}><FolderPlus size={15} /></button>
        <button class="remote-icon" title={t.refresh} aria-label={t.refresh} onClick={refresh}><RefreshCw size={15} /></button>
      </header>
      <div class="remote-filter"><input type="search" aria-label={t.filter} placeholder={t.filter} value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} /></div>
      <div class="remote-tree"><Rows path="" depth={0} /></div>
    </aside>
    <section class="remote-editor" aria-label={t.editor}>
      <div class="remote-toolbar remote-editor-toolbar">
        <div class="remote-tabstrip">
          <For each={tabs()}>{(tab) =>
            <div class="remote-tab" classList={{ selected: active() === tab }}>
              <button class="remote-entry" title={tab.path} aria-pressed={active() === tab} onClick={() => activate(tab)}>
                <FileIcon name={tab.path} /><span class="remote-name">{filename(tab.path)}</span>
              </button>
              <button class="remote-icon remote-tab-close" title={dirty().has(tab) ? t.unsaved + " · " + t.close : t.close} aria-label={t.close + " " + filename(tab.path)}
                disabled={busy().has(tab.path) || mutating()} onClick={() => close(tab)}>
                <Show when={dirty().has(tab)} fallback={<X size={14} />}><span class="remote-dirty" /></Show>
              </button>
            </div>
          }</For>
        </div>
        <button class="remote-icon remote-save" title={t.save} aria-label={t.save}
          disabled={!active() || !dirty().has(active()!) || busy().has(active()!.path) || mutating()} onClick={save}><Save size={17} /></button>
      </div>
      <Show when={active()}>{(tab) => <div class="remote-editor-path" title={tab().path}>{tab().path}<Show when={busy().has(tab().path)}><span>{t.saving}</span></Show></div>}</Show>
      <Show when={error()}><div class="remote-error" role="alert">{error()}<button class="remote-icon" aria-label={t.close} onClick={() => setError("")}><X size={15} /></button></div></Show>
      <Show when={!active()}><div class="remote-editor-empty"><FileCode size={32} /><strong>{busy().size ? t.loadingEditor : t.emptyEditor}</strong><span>{t.textOnly}</span></div></Show>
      <div class="remote-monaco" hidden={!active()} ref={container} />
    </section>
    <Show when={props.visible && props.connected && action()}>{(next) =>
      <div class="overlay remote-overlay">
        <form class="dialog" role="dialog" aria-modal="true" aria-label={next().name !== undefined ? t.delete : next().directory ? t.newFolder : t.newFile}
          onSubmit={submitAction} onKeyDown={(e) => { if (e.key === "Escape" && !mutating()) setAction(undefined); }}>
          <Show when={next().name !== undefined} fallback={<>
            <h2>{next().directory ? t.newFolder : t.newFile}</h2>
            <label>{t.entryName}<input value={name()} autofocus onInput={(e) => setName(e.currentTarget.value)} /></label>
          </>}>
            <h2>{t.delete}</h2><p>{t.confirmDelete(next().name!, next().directory)}</p>
            <Show when={tabs().some((tab) => dirty().has(tab) && (tab.path === join(next().path, next().name!) || tab.path.startsWith(join(next().path, next().name!) + "/")))}><p>{t.unsaved}</p></Show>
          </Show>
          <Show when={actionError()}><p role="alert">{actionError()}</p></Show>
          <div class="dialog-buttons">
            <button type="button" class="secondary" disabled={mutating()} onClick={() => setAction(undefined)}>{t.cancel}</button>
            <button class="primary" disabled={mutating() || next().name === undefined && !name().trim()}>{next().name !== undefined ? t.delete : t.create}</button>
          </div>
        </form>
      </div>
    }</Show>
  </div>;
}
