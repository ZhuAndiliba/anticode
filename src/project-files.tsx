import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight, File, FileCode, FilePlus, FileText, Folder, FolderOpen, FolderPlus, Pencil, RefreshCw, Save, Trash2, X } from "lucide-solid";
import type { editor } from "monaco-editor";
import { For, Show, batch, createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { askConfirm } from "./components/ConfirmDialog";
import { ResizeHandle } from "./components/ResizeHandle";
import { editorText as t } from "./locales/zh-CN";
import { resolvedTheme } from "./theme";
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
type Action = { directory: boolean; path: string } & ({ kind: "create" } | { kind: "delete" | "rename"; name: string });
type Props = { host: string; project: string; visible: boolean; connected: boolean };

const EXPLORER_WIDTH_KEY = "ag-explorer-width";
const EXPLORER_DEFAULT_WIDTH = 210;
const EXPLORER_MIN_WIDTH = 150;
const EXPLORER_MAX_WIDTH = 360;

const editorModule = () => import("./monaco");
type MonacoApi = Awaited<ReturnType<typeof editorModule>>["monaco"];

let monacoThemesDefined = false;

function ensureMonacoThemes(monaco: MonacoApi) {
  if (monacoThemesDefined) return;
  monaco.editor.defineTheme("ag-light", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: "7a8499", fontStyle: "italic" },
      { token: "keyword", foreground: "3952d6" },
      { token: "string", foreground: "1d7a4c" },
      { token: "number", foreground: "b05e12" },
      { token: "type", foreground: "0f6f8a" },
    ],
    colors: {
      "editor.background": "#fcfcfd",
      "editor.foreground": "#181b25",
      "editor.lineHighlightBackground": "#f4f5f8",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#d8e0fe",
      "editor.inactiveSelectionBackground": "#eaedf8",
      "editorCursor.foreground": "#4560f5",
      "editorLineNumber.foreground": "#969eb2",
      "editorLineNumber.activeForeground": "#4a5164",
      "editorGutter.background": "#fcfcfd",
      "editorIndentGuide.background1": "#ebedf4",
      "editorIndentGuide.activeBackground1": "#cfd5e6",
      "editorWidget.background": "#ffffff",
      "editorWidget.border": "#e6e8ef",
      "editorSuggestWidget.background": "#ffffff",
      "editorSuggestWidget.border": "#e6e8ef",
      "editorSuggestWidget.selectedBackground": "#eef1ff",
      "input.background": "#ffffff",
      "input.border": "#dce0ec",
      "scrollbarSlider.background": "#969eb233",
      "scrollbarSlider.hoverBackground": "#6e768a55",
      "scrollbarSlider.activeBackground": "#4560f566",
    },
  });
  monaco.editor.defineTheme("ag-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "6b7790", fontStyle: "italic" },
      { token: "keyword", foreground: "8ca0ff" },
      { token: "string", foreground: "7ee0a8" },
      { token: "number", foreground: "f4c77b" },
      { token: "type", foreground: "76d7ea" },
    ],
    colors: {
      "editor.background": "#0e1117",
      "editor.foreground": "#e9edf5",
      "editor.lineHighlightBackground": "#161b26",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#283963",
      "editor.inactiveSelectionBackground": "#1d2740",
      "editorCursor.foreground": "#6b83ff",
      "editorLineNumber.foreground": "#59647c",
      "editorLineNumber.activeForeground": "#b5bfd2",
      "editorGutter.background": "#0e1117",
      "editorIndentGuide.background1": "#1c2231",
      "editorIndentGuide.activeBackground1": "#313c54",
      "editorWidget.background": "#161b26",
      "editorWidget.border": "#2c3548",
      "editorSuggestWidget.background": "#161b26",
      "editorSuggestWidget.border": "#2c3548",
      "editorSuggestWidget.selectedBackground": "#242f4d",
      "input.background": "#121620",
      "input.border": "#2c3548",
      "scrollbarSlider.background": "#59647c44",
      "scrollbarSlider.hoverBackground": "#7e89a266",
      "scrollbarSlider.activeBackground": "#6b83ff88",
    },
  });
  monacoThemesDefined = true;
}

function readExplorerWidth(): number {
  try {
    const raw = Number(localStorage.getItem(EXPLORER_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= EXPLORER_MIN_WIDTH && raw <= EXPLORER_MAX_WIDTH) {
      return Math.round(raw);
    }
  } catch {
    // Ignore storage read errors
  }
  return EXPLORER_DEFAULT_WIDTH;
}

const join = (parent: string, name: string) => parent ? parent + "/" + name : name;
const toMonacoPath = (project: string, filePath: string) => {
  const normalizedProject = project.replace(/\\/g, "/").replace(/\/+$/, "");
  const full = join(normalizedProject, filePath);
  return full.startsWith("/") ? full : `/${full}`;
};
const filename = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
const inEntry = (path: string, entry: string) => path === entry || path.startsWith(entry + "/");
const actionTitle = (action: Action) => action.kind === "rename" ? t.rename : action.kind === "delete" ? t.delete : action.directory ? t.newFolder : t.newFile;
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
  const [explorerWidth, setExplorerWidth] = createSignal<number>(readExplorerWidth());
  const requests = new Map<string, symbol>();
  let container!: HTMLDivElement;
  let instance: editor.IStandaloneCodeEditor | undefined;
  let loadedMonaco: MonacoApi | undefined;
  let current: Tab | undefined;
  let alive = true;
  let connection = 0;
  let selectedOpen: string | undefined;
  let focusEditor = false;

  function updateExplorerWidth(next: number) {
    const clamped = Math.max(EXPLORER_MIN_WIDTH, Math.min(EXPLORER_MAX_WIDTH, Math.round(next)));
    setExplorerWidth(clamped);
    try {
      localStorage.setItem(EXPLORER_WIDTH_KEY, String(clamped));
    } catch {
      // Ignore storage write errors
    }
  }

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
    ensureMonacoThemes(monaco);
    loadedMonaco = monaco;
    if (alive && !instance) {
      const themeName = untrack(resolvedTheme) === "dark" ? "ag-dark" : "ag-light";
      instance = monaco.editor.create(container, {
        model: null,
        theme: themeName,
        automaticLayout: true,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        fontSize: 13,
        lineHeight: 20,
        tabSize: 2,
        padding: { top: 8, bottom: 8 },
        smoothScrolling: true,
        accessibilitySupport: "auto",
      });
      instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void save());
      setEditorReady(true);
    }
    return monaco;
  }

  createEffect(() => {
    const themeName = resolvedTheme() === "dark" ? "ag-dark" : "ag-light";
    if (editorReady() && loadedMonaco) {
      loadedMonaco.editor.setTheme(themeName);
    }
  });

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

  function makeTab(monaco: Awaited<ReturnType<typeof startEditor>>, path: string, content: string, saved = content): Tab {
    const uri = monaco.Uri.from({ scheme: "ssh", authority: encodeURIComponent(props.host), path: toMonacoPath(props.project, path) });
    const model = monaco.editor.createModel(content, undefined, uri);
    const tab: Tab = { path, model, saved, listener: model.onDidChangeContent(() => updateDirty(tab)) };
    return tab;
  }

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
      const tab = makeTab(monaco, path, content);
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

  async function close(tab: Tab) {
    if (busy().has(tab.path) || mutating()) return;
    if (dirty().has(tab)) {
      const confirmed = await askConfirm({
        title: t.unsaved,
        message: t.discard(filename(tab.path)),
        confirmLabel: t.close,
        tone: "warn",
      });
      if (!confirmed || !alive || busy().has(tab.path) || mutating() || !tabs().includes(tab)) return;
    }
    const old = tabs();
    const next = old.filter((item) => item !== tab);
    setTabs(next);
    if (active() === tab) setActive(next[Math.min(old.indexOf(tab), next.length - 1)]);
    disposeTab(tab);
  }

  function showAction(next: Action) {
    setName(next.kind === "rename" ? next.name : "");
    setActionError("");
    setAction(next);
  }

  function clearDirectories(target: string) {
    for (const key of Object.keys(dirs).filter((key) => inEntry(key.slice(1), target))) {
      requests.delete(key.slice(1));
      setDirs(key, undefined);
    }
  }

  async function renameEntry(next: Action, source: string, target: string, entryName: string) {
    if (source === target) return;
    if (tabs().some((tab) => inEntry(tab.path, target))) throw "entryOpen";
    const movePath = (path: string) => target + path.slice(source.length);
    const oldTabs = tabs().filter((tab) => inEntry(tab.path, source));
    const monaco = oldTabs.length ? (await editorModule()).monaco : undefined;
    await call("rename_project_entry", { path: source, name: entryName, directory: next.directory });
    if (!alive) return;
    if (monaco) {
      const replacements = new Map(oldTabs.map((tab) => {
        const renamed = makeTab(monaco, movePath(tab.path), value(tab), tab.saved);
        renamed.view = current === tab ? instance?.saveViewState() : tab.view;
        return [tab, renamed] as const;
      }));
      batch(() => {
        const selected = active();
        setTabs((old) => old.map((tab) => replacements.get(tab) ?? tab));
        if (selected && replacements.has(selected)) setActive(replacements.get(selected));
        for (const tab of replacements.values()) updateDirty(tab);
      });
      oldTabs.forEach(disposeTab);
    }
    clearDirectories(source);
    clearDirectories(target);
    const moved = [...expanded()].filter((path) => inEntry(path, source));
    setExpanded((old) => new Set([...old].map((path) => inEntry(path, source) ? movePath(path) : path)));
    for (const path of moved) void list(movePath(path));
  }

  async function submitAction(event: SubmitEvent) {
    event.preventDefault();
    const next = action();
    if (!next || mutating()) return;
    const entryName = name();
    const target = join(next.path, next.kind === "create" ? entryName : next.name);
    const affected = (path: string) => inEntry(path, target);
    if (next.kind !== "create" && [...busy()].some((path) =>
      affected(path) || next.kind === "rename" && inEntry(path, join(next.path, entryName)))) return;
    setMutating(true);
    setActionError("");
    try {
      if (next.kind === "rename") {
        await renameEntry(next, target, join(next.path, entryName), entryName);
      } else if (next.kind === "delete") {
        await call("delete_project_entry", { path: target, directory: next.directory });
        const removed = tabs().filter((tab) => affected(tab.path));
        const remaining = tabs().filter((tab) => !affected(tab.path));
        setTabs(remaining);
        if (active() && affected(active()!.path)) setActive(remaining.at(-1));
        removed.forEach(disposeTab);
        clearDirectories(target);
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
      <Show when={directoryAt(props.path)?.error}><div class="remote-tree-note">{directoryAt(props.path)?.error} <button type="button" onClick={() => list(props.path)}>{t.retry}</button></div></Show>
      <Show when={directoryAt(props.path)?.loading}><div class="remote-tree-note">{t.loading}</div></Show>
      <Show when={directoryAt(props.path)?.entries && !visible().length}><div class="remote-tree-note">{filter().trim() ? t.noResults : t.emptyDirectory}</div></Show>
      <For each={visible()}>{(entry) => {
        const path = join(props.path, entry.name);
        const isOpen = () => expanded().has(path) || !!filter().trim() && children(path).some((child) => matches(path, child));
        return <>
          <div class="remote-tree-row" classList={{ selected: active()?.path === path }} style={{ "padding-left": `${8 + props.depth * 14}px` }}>
            <button type="button" class="remote-entry" title={entry.name} aria-expanded={entry.directory ? isOpen() : undefined}
              onClick={() => entry.directory ? toggle(path, isOpen()) : void open(path)} disabled={!entry.directory && mutating()}>
              <Show when={entry.directory} fallback={<><span class="remote-chevron" /><FileIcon name={entry.name} /></>}>
                {isOpen() ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {isOpen() ? <FolderOpen class="folder-icon" size={15} /> : <Folder class="folder-icon" size={15} />}
              </Show>
              <span class="remote-name">{entry.name}</span>
            </button>
            <div class="remote-row-actions">
              <Show when={entry.directory}>
                <button type="button" class="remote-icon" title={t.newFile} aria-label={t.newFile} onClick={() => showAction({ kind: "create", path, directory: false })}><FilePlus size={13} /></button>
                <button type="button" class="remote-icon" title={t.newFolder} aria-label={t.newFolder} onClick={() => showAction({ kind: "create", path, directory: true })}><FolderPlus size={13} /></button>
              </Show>
              <button type="button" class="remote-icon" title={t.rename} aria-label={t.rename + " " + entry.name} onClick={() => showAction({ kind: "rename", path: props.path, directory: entry.directory, name: entry.name })}><Pencil size={13} /></button>
              <button type="button" class="remote-icon" title={t.delete} aria-label={t.delete + " " + entry.name} onClick={() => showAction({ kind: "delete", path: props.path, directory: entry.directory, name: entry.name })}><Trash2 size={13} /></button>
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

  return <div class="remote-workbench" style={{ "--explorer-width": `${explorerWidth()}px` }} hidden={!props.visible || !props.connected}>
    <aside class="remote-explorer" aria-label={t.explorer}>
      <header class="remote-toolbar">
        <strong>{t.explorer}</strong>
        <button type="button" class="remote-icon" title={t.newFile} aria-label={t.newFile} onClick={() => showAction({ kind: "create", path: "", directory: false })}><FilePlus size={14} /></button>
        <button type="button" class="remote-icon" title={t.newFolder} aria-label={t.newFolder} onClick={() => showAction({ kind: "create", path: "", directory: true })}><FolderPlus size={14} /></button>
        <button type="button" class="remote-icon" title={t.refresh} aria-label={t.refresh} onClick={refresh}><RefreshCw size={14} /></button>
      </header>
      <div class="remote-filter"><input type="search" aria-label={t.filter} placeholder={t.filter} value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} /></div>
      <div class="remote-tree"><Rows path="" depth={0} /></div>
    </aside>
    <ResizeHandle
      direction="horizontal"
      onResize={(delta) => updateExplorerWidth(explorerWidth() + delta)}
      onReset={() => updateExplorerWidth(EXPLORER_DEFAULT_WIDTH)}
      ariaLabel={t.explorer}
    />
    <section class="remote-editor" aria-label={t.editor}>
      <div class="remote-toolbar remote-editor-toolbar">
        <div class="remote-tabstrip" role="tablist" aria-label={t.editor}>
          <For each={tabs()}>{(tab) =>
            <div class="remote-tab" classList={{ selected: active() === tab }}>
              <button type="button" class="remote-entry" title={tab.path} aria-pressed={active() === tab} onClick={() => activate(tab)}>
                <FileIcon name={tab.path} /><span class="remote-name">{filename(tab.path)}</span>
              </button>
              <button type="button" class="remote-icon remote-tab-close" title={dirty().has(tab) ? t.unsaved + " · " + t.close : t.close} aria-label={t.close + " " + filename(tab.path)}
                disabled={busy().has(tab.path) || mutating()} onClick={() => void close(tab)}>
                <Show when={dirty().has(tab)} fallback={<X size={13} />}><span class="remote-dirty" /></Show>
              </button>
            </div>
          }</For>
        </div>
        <button type="button" class="remote-icon remote-save" title={t.save} aria-label={t.save}
          disabled={!active() || !dirty().has(active()!) || busy().has(active()!.path) || mutating()} onClick={save}><Save size={15} /></button>
      </div>
      <Show when={active()}>{(tab) => <div class="remote-editor-path" title={tab().path}><span>{tab().path}</span><Show when={busy().has(tab().path)}><span class="remote-saving">{t.saving}</span></Show></div>}</Show>
      <Show when={error()}><div class="remote-error" role="alert"><span>{error()}</span><button type="button" class="remote-icon" aria-label={t.close} onClick={() => setError("")}><X size={14} /></button></div></Show>
      <Show when={!active()}><div class="remote-editor-empty"><div class="remote-editor-empty-icon"><FileCode size={24} /></div><strong>{busy().size ? t.loadingEditor : t.emptyEditor}</strong><span>{t.textOnly}</span></div></Show>
      <div class="remote-monaco" hidden={!active()} ref={container} />
    </section>
    <Show when={props.visible && props.connected && action()}>{(next) =>
      <div
        class="overlay remote-overlay"
        onClick={(e) => {
          if (e.target === e.currentTarget && !mutating()) setAction(undefined);
        }}
      >
        <form class="dialog remote-action-dialog" role="dialog" aria-modal="true" aria-label={actionTitle(next())}
          onSubmit={submitAction} onKeyDown={(e) => { if (e.key === "Escape" && !mutating()) setAction(undefined); }}>
          <h2>{actionTitle(next())}</h2>
          {(() => {
            const entry = next();
            return entry.kind === "delete" ? <>
              <p>{t.confirmDelete(entry.name, entry.directory)}</p>
              <Show when={tabs().some((tab) => dirty().has(tab) && inEntry(tab.path, join(entry.path, entry.name)))}><p class="remote-action-warn">{t.unsaved}</p></Show>
            </> : <label>{t.entryName}<input value={name()} autofocus onInput={(e) => setName(e.currentTarget.value)} /></label>;
          })()}
          <Show when={actionError()}><p class="notice error" role="alert">{actionError()}</p></Show>
          <div class="dialog-buttons">
            <button type="button" class="secondary" disabled={mutating()} onClick={() => setAction(undefined)}>{t.cancel}</button>
            <button
              type="submit"
              class={next().kind === "delete" ? "primary danger-btn" : "primary"}
              disabled={mutating() || next().kind !== "delete" && !name().trim()}
            >
              {next().kind === "create" ? t.create : actionTitle(next())}
            </button>
          </div>
        </form>
      </div>
    }</Show>
  </div>;
}
