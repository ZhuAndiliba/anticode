import { invoke } from "@tauri-apps/api/core";
import {
  AtSign,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  ExternalLink,
  FileCode,
  FilePlus,
  FolderOpen,
  FolderPlus,
  Globe,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Save,
  Trash2,
  X,
} from "lucide-solid";
import type { editor } from "monaco-editor";
import { For, Show, batch, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { askConfirm } from "./components/ConfirmDialog";
import { FileTypeIcon } from "./components/FileTypeIcon";
import { MarkdownMessage } from "./components/MarkdownMessage";
import { ResizeHandle } from "./components/ResizeHandle";
import { commonText, editorText as t } from "./locales/zh-CN";
import { resolvedTheme } from "./theme";
import "./project-files.css";
import { projectFilesText as zh } from "./locales/zh-CN";
import { copyText } from "./lib/clipboard";
import { formatFileCitation } from "./lib/droppedFiles";
import { reorderTabs, selectTreeItems, uncoveredTreeItems, type TreeItem } from "./lib/fileTreeSelection";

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
type MdViewMode = "code" | "split" | "preview";
type RowMenuState = {
  x: number;
  y: number;
  path: string;
  parent: string;
  name: string;
  directory: boolean;
};

export type OpenFileRequest = {
  host?: string;
  project?: string;
  path: string;
  startLine?: number;
  endLine?: number;
  column?: number;
  nonce: number;
};

export type ProjectFilesProps = {
  host: string;
  project: string;
  visible: boolean;
  connected: boolean;
  openFileRequest?: OpenFileRequest | null;
  onCiteSelection?: (citation: string) => void;
  onCiteSelectedCode?: (snippets: { path: string; startLine: number; endLine: number; text: string; unsaved: boolean }[]) => void;
  onRevealInExplorer?: (path: string) => void;
  onOpenInExternalEditor?: (path: string, line?: number) => void;
  onPreviewHtml?: (path: string) => void;
};

const EXPLORER_WIDTH_KEY = "ag-explorer-width";
const EXPLORER_DEFAULT_WIDTH = 216;
const EXPLORER_MIN_WIDTH = 150;
const EXPLORER_MAX_WIDTH = 380;

const editorModule = () => import("./monaco");
export type MonacoApi = Awaited<ReturnType<typeof editorModule>>["monaco"];

let monacoThemesDefined = false;

export function ensureMonacoThemes(monaco: MonacoApi) {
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
      "diffEditor.insertedLineBackground": "#1f9d6318",
      "diffEditor.insertedTextBackground": "#1f9d6330",
      "diffEditor.removedLineBackground": "#d6453a18",
      "diffEditor.removedTextBackground": "#d6453a30",
      "diffEditor.border": "#e6e8ef",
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
      "diffEditor.insertedLineBackground": "#3dd68c1a",
      "diffEditor.insertedTextBackground": "#3dd68c33",
      "diffEditor.removedLineBackground": "#f26d631a",
      "diffEditor.removedTextBackground": "#f26d6333",
      "diffEditor.border": "#2c3548",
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

const join = (parent: string, name: string) => (parent ? parent + "/" + name : name);
const toMonacoPath = (project: string, filePath: string) => {
  const normalizedProject = project.replace(/\\/g, "/").replace(/\/+$/, "");
  const full = join(normalizedProject, filePath);
  return full.startsWith("/") ? full : `/${full}`;
};
const toFullProjectPath = (project: string, relPath: string) => {
  const usesBackslash = project.includes("\\") && !project.includes("/");
  const cleanProject = project.replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/^[\\/]+/, "");
  if (!cleanRel) return cleanProject;
  if (usesBackslash) {
    return `${cleanProject}\\${cleanRel.replace(/\//g, "\\")}`;
  }
  return `${cleanProject}/${cleanRel.replace(/\\/g, "/")}`;
};
const filename = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
const inEntry = (path: string, entry: string) => path === entry || path.startsWith(entry + "/");
const isMarkdownPath = (path: string) => /\.(md|mdx|markdown)$/i.test(path);
const actionTitle = (action: Action) =>
  action.kind === "rename" ? commonText.rename : action.kind === "delete" ? commonText.delete : action.directory ? t.newFolder : t.newFile;
const describeError = (message: string, error: unknown) => `${message}：${t.errors[String(error)] ?? String(error)}`;

function parseEmbeddedLineRange(raw: string): { path: string; startLine?: number; endLine?: number } {
  const match = raw.match(/^(.*)#L(\d+)(?:-L?(\d+))?$/i);
  if (!match) return { path: raw };
  const startLine = Number(match[2]);
  const endLine = match[3] ? Number(match[3]) : undefined;
  return {
    path: match[1],
    startLine: Number.isFinite(startLine) && startLine > 0 ? startLine : undefined,
    endLine: endLine && Number.isFinite(endLine) && endLine > 0 ? endLine : undefined,
  };
}

export function toProjectRelativePath(project: string, rawPath: string): string | null {
  let clean = rawPath.trim();
  if (!clean) return null;

  if (/^file:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      clean = decodeURIComponent(parsed.pathname);
      if (/^\/[a-zA-Z]:\//.test(clean)) clean = clean.slice(1);
    } catch {
      return null;
    }
  }

  clean = clean.replace(/\\/g, "/");
  const normProject = project.replace(/\\/g, "/").replace(/\/+$/, "");

  const isAbsolute = clean.startsWith("/") || /^[a-zA-Z]:\//.test(clean);
  let relative = clean;

  if (isAbsolute && normProject) {
    const winStyle = /^[a-zA-Z]:\//.test(normProject) || /^[a-zA-Z]:\//.test(clean);
    const comparePath = winStyle ? clean.toLowerCase() : clean;
    const compareRoot = winStyle ? normProject.toLowerCase() : normProject;
    if (comparePath === compareRoot) return null;
    if (comparePath.startsWith(compareRoot + "/")) {
      relative = clean.slice(normProject.length + 1);
    } else {
      return null;
    }
  }

  relative = relative.replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!relative) return null;
  const parts = relative.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return parts.join("/");
}

export default function ProjectFiles(props: ProjectFilesProps) {
  const [dirs, setDirs] = createStore<Record<string, Directory | undefined>>({});
  const [expanded, setExpanded] = createSignal(new Set<string>([""]));
  const [treeSelection, setTreeSelection] = createSignal<TreeItem[]>([]);
  let treeAnchor: string | undefined;
  const [tabs, setTabs] = createSignal<Tab[]>([]);
  let draggedTab: Tab | undefined;
  const [tabDrop, setTabDrop] = createSignal<{ tab: Tab; after: boolean }>();
  const [active, setActive] = createSignal<Tab>();
  const [dirty, setDirty] = createSignal(new Set<Tab>());
  const [busy, setBusy] = createSignal(new Set<string>());
  const [filter, setFilter] = createSignal("");
  const [error, setError] = createSignal("");
  const [statusHint, setStatusHint] = createSignal("");
  const [action, setAction] = createSignal<Action>();
  const [name, setName] = createSignal("");
  const [actionError, setActionError] = createSignal("");
  const [mutating, setMutating] = createSignal(false);
  const [editorReady, setEditorReady] = createSignal(false);
  const [explorerWidth, setExplorerWidth] = createSignal<number>(readExplorerWidth());
  const [mdMode, setMdMode] = createSignal<MdViewMode>("code");
  const [mdContent, setMdContent] = createSignal("");
  const [rowMenu, setRowMenu] = createSignal<RowMenuState | null>(null);

  const requests = new Map<string, symbol>();
  let container!: HTMLDivElement;
  let instance: editor.IStandaloneCodeEditor | undefined;
  let loadedMonaco: MonacoApi | undefined;
  let highlightDecorations: editor.IEditorDecorationsCollection | undefined;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  let current: Tab | undefined;
  let alive = true;
  let connection = 0;
  let selectedOpen: string | undefined;
  let focusEditor = false;
  let lastHandledNonce = -1;

  const activeIsMarkdown = createMemo(() => {
    const tab = active();
    return tab ? isMarkdownPath(tab.path) : false;
  });

  const activeIsHtml = createMemo(() => {
    const tab = active();
    return tab ? /\.html?$/i.test(tab.path) : false;
  });

  const effectiveMdMode = createMemo<MdViewMode>(() => (activeIsMarkdown() ? mdMode() : "code"));

  function flashHint(message: string) {
    setStatusHint(message);
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => setStatusHint(""), 2200);
  }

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
  const awaiting = (path: string, value: boolean) =>
    setBusy((old) => {
      const next = new Set(old);
      if (value) next.add(path);
      else next.delete(path);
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
      setTreeSelection([]);
      treeAnchor = undefined;
      untrack(() => {
        for (const key of Object.keys(dirs)) setDirs(key, undefined);
      });
    }
  });

  function toggle(path: string, isOpen: boolean) {
    setExpanded((old) => {
      const next = new Set(old);
      if (isOpen) next.delete(path);
      else next.add(path);
      return next;
    });
    if (!isOpen && !directoryAt(path)?.entries && !directoryAt(path)?.loading) void list(path);
  }

  function emitCitation(citation: string) {
    if (props.onCiteSelection) {
      props.onCiteSelection(citation);
      flashHint(zh.emitCitation(citation));
    } else {
      void copyText(citation).then((ok) => {
        if (ok) flashHint(zh.emitCitation2(citation));
      });
    }
  }

  function citeCurrentEditorSelection() {
    const tab = active();
    if (!tab) return;
    const sel = instance?.getSelection();
    if (sel && !sel.isEmpty()) {
      const startLine = sel.startLineNumber;
      const endLine = sel.endColumn === 1 && sel.endLineNumber > startLine ? sel.endLineNumber - 1 : sel.endLineNumber;
      const citation = startLine === endLine ? `@${tab.path}#L${startLine}` : `@${tab.path}#L${startLine}-L${endLine}`;
      emitCitation(citation);
      return;
    }
    const pos = instance?.getPosition();
    if (pos) {
      emitCitation(`@${tab.path}#L${pos.lineNumber}`);
    } else {
      emitCitation(`@${tab.path}`);
    }
  }

  function citeSelectedCode() {
    const tab = active();
    const model = instance?.getModel();
    if (!tab || !model || !props.onCiteSelectedCode) return;
    const selections = (instance?.getSelections() ?? []).filter((selection) => !selection.isEmpty())
      .sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn);
    if (!selections.length) {
      citeCurrentEditorSelection();
      return;
    }
    props.onCiteSelectedCode(selections.map((selection) => ({
      path: tab.path,
      startLine: selection.startLineNumber,
      endLine: selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
        ? selection.endLineNumber - 1 : selection.endLineNumber,
      text: model.getValueInRange(selection),
      unsaved: dirty().has(tab),
    })));
  }

  async function revealPath(relPath: string) {
    const full = toFullProjectPath(props.project, relPath);
    if (props.onRevealInExplorer) {
      props.onRevealInExplorer(full);
      return;
    }
    try {
      await invoke("reveal_in_explorer", { host: props.host, path: full });
    } catch (err) {
      setError(zh.revealPath(String(err)));
    }
  }

  async function openExternal(relPath: string, line?: number) {
    const full = toFullProjectPath(props.project, relPath);
    if (props.onOpenInExternalEditor) {
      props.onOpenInExternalEditor(full, line);
      return;
    }
    try {
      await invoke("open_in_external_editor", {
        host: props.host,
        path: full,
        line: line ?? null,
        column: null,
        editor: "auto",
      });
    } catch (err) {
      setError(zh.openExternal(String(err)));
    }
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
      instance.addAction({
        id: "ag.citeSelection",
        label: zh.startEditorLabel,
        contextMenuGroupId: "navigation",
        contextMenuOrder: 1.5,
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyL],
        run: () => {
          citeCurrentEditorSelection();
        },
      });
      if (props.onCiteSelectedCode) instance.addAction({
        id: "ag.citeSelectedCode",
        label: zh.citeSelectedCode,
        contextMenuGroupId: "navigation",
        contextMenuOrder: 1.6,
        run: citeSelectedCode,
      });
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
      highlightDecorations?.clear();
      instance.setModel(next?.model ?? null);
      if (next?.view) instance.restoreViewState(next.view);
      current = next;
    }
    if (next && isMarkdownPath(next.path)) {
      setMdContent(next.model.getValue());
    } else {
      setMdContent("");
    }
    if (focusEditor && props.visible && effectiveMdMode() !== "preview") {
      focusEditor = false;
      instance.focus();
    }
  });

  // Relayout Monaco when toggling Markdown preview modes or becoming visible
  createEffect(() => {
    const mode = effectiveMdMode();
    const isVis = props.visible;
    const hasTab = !!active();
    if (isVis && hasTab && mode !== "preview" && instance) {
      requestAnimationFrame(() => instance?.layout());
    }
  });

  function activate(tab: Tab) {
    if (active() === tab && props.visible && effectiveMdMode() !== "preview") {
      instance?.focus();
    } else {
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
    const uri = monaco.Uri.from({
      scheme: "ssh",
      authority: encodeURIComponent(props.host),
      path: toMonacoPath(props.project, path),
    });
    const existingModel = monaco.editor.getModel(uri);
    const model = existingModel ?? monaco.editor.createModel(content, undefined, uri);
    if (existingModel && existingModel.getValue() !== content) {
      existingModel.setValue(content);
    }
    const tab: Tab = {
      path,
      model,
      saved,
      listener: model.onDidChangeContent(() => {
        updateDirty(tab);
        if (untrack(active) === tab && isMarkdownPath(tab.path)) {
          setMdContent(tab.model.getValue());
        }
      }),
    };
    return tab;
  }

  async function open(path: string): Promise<Tab | undefined> {
    selectedOpen = path;
    const existing = tabs().find((tab) => tab.path === path);
    if (existing) {
      activate(existing);
      return existing;
    }
    if (busy().has(path)) return undefined;
    awaiting(path, true);
    setError("");
    const generation = connection;
    try {
      const content = await call<string>("read_project_file", { path });
      if (!alive || connection !== generation) return undefined;
      const monaco = await startEditor();
      if (!alive || connection !== generation) return undefined;
      const already = tabs().find((tab) => tab.path === path);
      if (already) {
        activate(already);
        return already;
      }
      const tab = makeTab(monaco, path, content);
      setTabs((old) => [...old, tab]);
      if (selectedOpen === path) activate(tab);
      return tab;
    } catch (err) {
      if (alive && connection === generation) setError(describeError(t.openError, err));
      return undefined;
    } finally {
      awaiting(path, false);
    }
  }

  function revealAndHighlight(tab: Tab, startLine?: number, endLine?: number, column?: number) {
    if (!instance || !loadedMonaco || !startLine) return;
    if (instance.getModel() !== tab.model) {
      instance.setModel(tab.model);
      current = tab;
    }
    const maxLine = Math.max(1, tab.model.getLineCount());
    const from = Math.max(1, Math.min(startLine, maxLine));
    const to = endLine ? Math.max(from, Math.min(endLine, maxLine)) : from;
    const col = Math.max(1, column ?? 1);

    if (effectiveMdMode() === "preview") {
      setMdMode("split");
    }

    requestAnimationFrame(() => {
      if (!alive || !instance || !loadedMonaco || instance.getModel() !== tab.model) return;
      instance.layout();
      instance.revealLineInCenter(from);
      instance.setPosition({ lineNumber: from, column: col });
      if (props.visible) instance.focus();

      highlightDecorations?.clear();
      highlightDecorations = instance.createDecorationsCollection([
        {
          range: new loadedMonaco.Range(from, 1, to, 1),
          options: {
            isWholeLine: true,
            className: "ag-line-flash-highlight",
            linesDecorationsClassName: "ag-line-flash-gutter",
          },
        },
      ]);
      if (highlightTimer) clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => {
        highlightDecorations?.clear();
      }, 2400);
    });
  }

  async function openByRawPath(rawPath: string, startLine?: number, endLine?: number, column?: number) {
    const parsed = parseEmbeddedLineRange(rawPath);
    const relPath = toProjectRelativePath(props.project, parsed.path);
    if (!relPath) {
      setError(zh.openByRawPath(rawPath));
      return;
    }
    const targetStart = startLine ?? parsed.startLine;
    const targetEnd = endLine ?? parsed.endLine;
    const tab = await open(relPath);
    if (!tab || !alive) return;
    if (targetStart) {
      revealAndHighlight(tab, targetStart, targetEnd, column);
    }
  }

  // Handle external openFileRequest (e.g. from chat file chips, QuickOpen, WorkspaceSearch)
  createEffect(() => {
    const req = props.openFileRequest;
    const isConnected = props.connected;
    if (!req || !isConnected || req.nonce === lastHandledNonce) return;
    if (req.host && req.host !== props.host) return;
    if (req.project && req.project !== props.project) return;
    lastHandledNonce = req.nonce;
    untrack(() => {
      void openByRawPath(req.path, req.startLine, req.endLine, req.column);
    });
  });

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
    } finally {
      awaiting(tab.path, false);
    }
  }

  function disposeTab(tab: Tab) {
    tab.listener.dispose();
    tab.model.dispose();
    setDirty((old) => {
      const next = new Set(old);
      next.delete(tab);
      return next;
    });
  }

  async function close(tab: Tab) {
    if (busy().has(tab.path) || mutating()) return;
    if (dirty().has(tab)) {
      const confirmed = await askConfirm({
        title: t.unsaved,
        message: t.discard(filename(tab.path)),
        confirmLabel: commonText.close,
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
      const replacements = new Map(
        oldTabs.map((tab) => {
          const renamed = makeTab(monaco, movePath(tab.path), value(tab), tab.saved);
          renamed.view = current === tab ? instance?.saveViewState() : tab.view;
          return [tab, renamed] as const;
        }),
      );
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
    setTreeSelection((items) => items.map((item) => inEntry(item.path, source) ? { ...item, path: movePath(item.path) } : item));
    if (treeAnchor && inEntry(treeAnchor, source)) treeAnchor = movePath(treeAnchor);
    const moved = [...expanded()].filter((path) => inEntry(path, source));
    setExpanded((old) => new Set([...old].map((path) => (inEntry(path, source) ? movePath(path) : path))));
    for (const path of moved) void list(movePath(path));
  }

  async function submitAction(event: SubmitEvent) {
    event.preventDefault();
    const next = action();
    if (!next || mutating()) return;
    const entryName = name();
    const target = join(next.path, next.kind === "create" ? entryName : next.name);
    const affected = (path: string) => inEntry(path, target);
    if (
      next.kind !== "create" &&
      [...busy()].some(
        (path) => affected(path) || (next.kind === "rename" && inEntry(path, join(next.path, entryName))),
      )
    )
      return;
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
        setTreeSelection((items) => items.filter((item) => !affected(item.path)));
        if (treeAnchor && affected(treeAnchor)) treeAnchor = undefined;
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
    } finally {
      setMutating(false);
    }
  }

  function openRowMenu(event: MouseEvent, entry: Entry, parent: string, path: string) {
    event.preventDefault();
    event.stopPropagation();
    const menuWidth = 216;
    const menuHeight = entry.directory ? 300 : 244;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const x = Math.max(8, Math.min(event.clientX, vw - menuWidth - 8));
    const y = Math.max(8, Math.min(event.clientY, vh - menuHeight - 8));
    setRowMenu({ x, y, path, parent, name: entry.name, directory: entry.directory });
  }

  // Close row context menu on outside click / Escape
  createEffect(() => {
    if (!rowMenu()) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".remote-context-menu")) return;
      setRowMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setRowMenu(null);
    };
    const onScroll = () => setRowMenu(null);
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    onCleanup(() => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    });
  });

  function matches(parent: string, entry: Entry): boolean {
    const query = filter().trim().toLowerCase();
    return (
      !query ||
      entry.name.toLowerCase().includes(query) ||
      (entry.directory && children(join(parent, entry.name)).some((child) => matches(join(parent, entry.name), child)))
    );
  }

  function visibleTreeItems(parent = ""): TreeItem[] {
    return children(parent).flatMap((entry) => {
      if (!matches(parent, entry)) return [];
      const path = join(parent, entry.name);
      const open = entry.directory && (expanded().has(path) ||
        (!!filter().trim() && children(path).some((child) => matches(path, child))));
      return [{ path, directory: entry.directory }, ...(open ? visibleTreeItems(path) : [])];
    });
  }

  function citationItems(target: TreeItem) {
    const selected = treeSelection();
    return uncoveredTreeItems(selected.some((item) => item.path === target.path) ? selected : [target]);
  }

  function Rows(rowProps: { path: string; depth: number }) {
    const visible = createMemo(() => {
      const entries = children(rowProps.path);
      return filter().trim() ? entries.filter((entry) => matches(rowProps.path, entry)) : entries;
    });
    const batchSize = 120;
    const [renderCount, setRenderCount] = createSignal(batchSize);
    const rendered = createMemo(() => visible().slice(0, renderCount()));
    createEffect(() => {
      if (!props.visible || renderCount() >= visible().length) return;
      const frame = requestAnimationFrame(() => setRenderCount((count) => count + batchSize));
      onCleanup(() => cancelAnimationFrame(frame));
    });
    return (
      <>
        <Show when={directoryAt(rowProps.path)?.error}>
          <div class="remote-tree-note">
            {directoryAt(rowProps.path)?.error}{" "}
            <button type="button" onClick={() => list(rowProps.path)}>
              {commonText.retry}
            </button>
          </div>
        </Show>
        <Show when={directoryAt(rowProps.path)?.loading}>
          <div class="remote-tree-note">{t.loading}</div>
        </Show>
        <Show when={directoryAt(rowProps.path)?.entries && !visible().length}>
          <div class="remote-tree-note">{filter().trim() ? t.noResults : t.emptyDirectory}</div>
        </Show>
        <For each={rendered()}>
          {(entry) => {
            const path = join(rowProps.path, entry.name);
            const isOpen = () =>
              expanded().has(path) ||
              (!!filter().trim() && children(path).some((child) => matches(path, child)));
            return (
              <>
                <div
                  class="remote-tree-row"
                  classList={{
                    selected: treeSelection().some((item) => item.path === path) || active()?.path === path,
                    "menu-open": rowMenu()?.path === path,
                  }}
                  style={{ "padding-left": `${8 + rowProps.depth * 14}px` }}
                  draggable={true}
                  onDragStart={(e) => {
                    if (!e.dataTransfer) return;
                    e.dataTransfer.effectAllowed = "copy";
                    const items = citationItems({ path, directory: entry.directory });
                    e.dataTransfer.setData(
                      "application/x-antigravity-file",
                      JSON.stringify({ host: props.host, project: props.project, paths: items.map((item) => item.path) }),
                    );
                    e.dataTransfer.setData("text/plain", items.map((item) => formatFileCitation(item.path)).join(" "));
                  }}
                  onContextMenu={(e) => openRowMenu(e, entry, rowProps.path, path)}
                >
                  <button
                    type="button"
                    class="remote-entry"
                    title={path}
                    aria-expanded={entry.directory ? isOpen() : undefined}
                    onClick={(event) => {
                      const additive = event.ctrlKey || event.metaKey;
                      const range = event.shiftKey;
                      setTreeSelection(selectTreeItems(
                        treeSelection(), range ? visibleTreeItems() : [], { path, directory: entry.directory },
                        treeAnchor, range, additive,
                      ));
                      if (!range) treeAnchor = path;
                      if (!range && !additive) entry.directory ? toggle(path, isOpen()) : void open(path);
                    }}
                    disabled={!entry.directory && mutating()}
                  >
                    <Show
                      when={entry.directory}
                      fallback={
                        <>
                          <span class="remote-chevron" />
                          <FileTypeIcon name={entry.name} size={15} />
                        </>
                      }
                    >
                      {isOpen() ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <FileTypeIcon name={entry.name} directory open={isOpen()} size={15} />
                    </Show>
                    <span class="remote-name">{entry.name}</span>
                  </button>
                  <div class="remote-row-actions">
                    <Show when={entry.directory}>
                      <button
                        type="button"
                        class="remote-icon"
                        title={t.newFile}
                        aria-label={t.newFile}
                        onClick={() => showAction({ kind: "create", path, directory: false })}
                      >
                        <FilePlus size={13} />
                      </button>
                      <button
                        type="button"
                        class="remote-icon"
                        title={t.newFolder}
                        aria-label={t.newFolder}
                        onClick={() => showAction({ kind: "create", path, directory: true })}
                      >
                        <FolderPlus size={13} />
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="remote-icon"
                      title={zh.title}
                      aria-label={zh.ariaLabel(entry.name)}
                      onClick={() => emitCitation(formatFileCitation(path))}
                    >
                      <AtSign size={13} />
                    </button>
                    <button
                      type="button"
                      class="remote-icon"
                      title={commonText.moreActions}
                      aria-label={zh.ariaLabel2(entry.name)}
                      onClick={(e) => openRowMenu(e, entry, rowProps.path, path)}
                    >
                      <MoreHorizontal size={13} />
                    </button>
                  </div>
                </div>
                <Show when={entry.directory && isOpen()}>
                  <Rows path={path} depth={rowProps.depth + 1} />
                </Show>
              </>
            );
          }}
        </For>
      </>
    );
  }

  onCleanup(() => {
    alive = false;
    if (highlightTimer) clearTimeout(highlightTimer);
    if (hintTimer) clearTimeout(hintTimer);
    requests.clear();
    highlightDecorations?.clear();
    instance?.dispose();
    for (const tab of tabs()) {
      tab.listener.dispose();
      tab.model.dispose();
    }
  });

  return (
    <div
      class="remote-workbench"
      style={{ "--explorer-width": `${explorerWidth()}px` }}
      hidden={!props.visible || !props.connected}
    >
      <aside class="remote-explorer" aria-label={t.explorer}>
        <header class="remote-toolbar">
          <strong>{t.explorer}</strong>
          <button
            type="button"
            class="remote-icon"
            title={t.newFile}
            aria-label={t.newFile}
            onClick={() => showAction({ kind: "create", path: "", directory: false })}
          >
            <FilePlus size={14} />
          </button>
          <button
            type="button"
            class="remote-icon"
            title={t.newFolder}
            aria-label={t.newFolder}
            onClick={() => showAction({ kind: "create", path: "", directory: true })}
          >
            <FolderPlus size={14} />
          </button>
          <button type="button" class="remote-icon" title={t.refresh} aria-label={t.refresh} onClick={refresh}>
            <RefreshCw size={14} />
          </button>
        </header>
        <div class="remote-filter">
          <input
            type="search"
            aria-label={t.filter}
            placeholder={t.filter}
            value={filter()}
            onInput={(e) => setFilter(e.currentTarget.value)}
          />
        </div>
        <div class="remote-tree">
          <Rows path="" depth={0} />
        </div>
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
            <For each={tabs()}>
              {(tab) => (
                <div class="remote-tab" classList={{
                  selected: active() === tab,
                  "drop-before": tabDrop()?.tab === tab && !tabDrop()?.after,
                  "drop-after": tabDrop()?.tab === tab && Boolean(tabDrop()?.after),
                }}
                  onDragOver={(event) => {
                    if (!draggedTab || !event.dataTransfer) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    const bounds = event.currentTarget.getBoundingClientRect();
                    setTabDrop(draggedTab === tab ? undefined : { tab, after: event.clientX >= bounds.left + bounds.width / 2 });
                  }}
                  onDragLeave={(event) => {
                    if (tabDrop()?.tab === tab && !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
                      setTabDrop(undefined);
                    }
                  }}
                  onDrop={(event) => {
                    const source = draggedTab;
                    const target = tabDrop();
                    if (!source) return;
                    event.preventDefault();
                    draggedTab = undefined;
                    setTabDrop(undefined);
                    if (target?.tab === tab) setTabs((old) => reorderTabs(old, source, tab, target.after));
                  }}
                >
                  <button
                    type="button"
                    class="remote-entry"
                    title={tab.path}
                    aria-pressed={active() === tab}
                    draggable
                    onDragStart={(event) => {
                      if (!event.dataTransfer) return;
                      draggedTab = tab;
                      event.dataTransfer.setData("application/x-antigravity-editor-tab", "tab");
                      event.dataTransfer.effectAllowed = "move";
                    }}
                    onDragEnd={() => {
                      draggedTab = undefined;
                      setTabDrop(undefined);
                    }}
                    onClick={() => activate(tab)}
                  >
                    <FileTypeIcon name={filename(tab.path)} size={14} />
                    <span class="remote-name">{filename(tab.path)}</span>
                  </button>
                  <button
                    type="button"
                    class="remote-icon remote-tab-close"
                    title={dirty().has(tab) ? `${t.unsaved} (${commonText.close})` : commonText.close}
                    aria-label={commonText.close + " " + filename(tab.path)}
                    disabled={busy().has(tab.path) || mutating()}
                    onClick={() => void close(tab)}
                  >
                    <Show when={dirty().has(tab)} fallback={<X size={13} />}>
                      <span class="remote-dirty" />
                    </Show>
                  </button>
                </div>
              )}
            </For>
          </div>
          <Show when={activeIsMarkdown()}>
            <div class="remote-md-toggle" role="group" aria-label={zh.ariaLabel3}>
              <button
                type="button"
                class="remote-md-btn"
                classList={{ active: mdMode() === "code" }}
                title={zh.title3}
                onClick={() => setMdMode("code")}
              >
                <Code2 size={13} />
                <span>{zh.span}</span>
              </button>
              <button
                type="button"
                class="remote-md-btn"
                classList={{ active: mdMode() === "split" }}
                title={zh.title4}
                onClick={() => setMdMode("split")}
              >
                <Columns2 size={13} />
                <span>{zh.span2}</span>
              </button>
              <button
                type="button"
                class="remote-md-btn"
                classList={{ active: mdMode() === "preview" }}
                title={zh.title5}
                onClick={() => setMdMode("preview")}
              >
                <BookOpen size={13} />
                <span>{zh.span3}</span>
              </button>
            </div>
          </Show>
          <Show when={activeIsHtml() && props.onPreviewHtml}>
            <div class="remote-md-toggle" role="group" aria-label="网页预览">
              <button
                type="button"
                class="remote-md-btn"
                title="在内置预览框中查看渲染后的网页"
                onClick={() => {
                  const tab = active();
                  if (tab) props.onPreviewHtml?.(tab.path);
                }}
              >
                <Globe size={13} />
                <span>预览网页</span>
              </button>
            </div>
          </Show>
          <button
            type="button"
            class="remote-icon remote-save"
            title={t.save}
            aria-label={t.save}
            disabled={!active() || !dirty().has(active()!) || busy().has(active()!.path) || mutating()}
            onClick={save}
          >
            <Save size={15} />
          </button>
        </div>
        <Show when={active()}>
          {(tab) => (
            <div class="remote-editor-path" title={tab().path}>
              <span class="remote-editor-path-text">{tab().path}</span>
              <div class="remote-editor-path-actions">
                <Show when={statusHint()}>
                  <span class="remote-status-hint" role="status">
                    {statusHint()}
                  </span>
                </Show>
                <Show when={busy().has(tab().path)}>
                  <span class="remote-saving">{commonText.saving}</span>
                </Show>
                <button
                  type="button"
                  class="remote-icon"
                  title={zh.title6}
                  aria-label={zh.ariaLabel4}
                  onClick={citeCurrentEditorSelection}
                >
                  <AtSign size={13} />
                </button>
                <button
                  type="button"
                  class="remote-icon"
                  title={zh.title7}
                  aria-label={zh.title7}
                  onClick={() =>
                    void copyText(tab().path).then((ok) => {
                      if (ok) flashHint(zh.text);
                    })
                  }
                >
                  <Copy size={13} />
                </button>
                <button
                  type="button"
                  class="remote-icon"
                  title={commonText.openInExternalEditor}
                  aria-label={commonText.openInExternalEditor}
                  onClick={() => void openExternal(tab().path, instance?.getPosition()?.lineNumber)}
                >
                  <ExternalLink size={13} />
                </button>
                <button
                  type="button"
                  class="remote-icon"
                  title={commonText.revealInFileManager}
                  aria-label={commonText.revealInFileManager}
                  onClick={() => void revealPath(tab().path)}
                >
                  <FolderOpen size={13} />
                </button>
              </div>
            </div>
          )}
        </Show>
        <Show when={error()}>
          <div class="remote-error" role="alert">
            <span>{error()}</span>
            <button type="button" class="remote-icon" aria-label={commonText.close} onClick={() => setError("")}>
              <X size={14} />
            </button>
          </div>
        </Show>
        <Show when={!active()}>
          <div class="remote-editor-empty">
            <div class="remote-editor-empty-icon">
              <FileCode size={24} />
            </div>
            <strong>{busy().size ? t.loadingEditor : t.emptyEditor}</strong>
            <span>{t.textOnly}</span>
          </div>
        </Show>
        <div
          class="remote-editor-stage"
          classList={{
            "md-split": effectiveMdMode() === "split",
            "md-preview-only": effectiveMdMode() === "preview",
          }}
          hidden={!active()}
        >
          <div
            class="remote-monaco"
            hidden={!active() || effectiveMdMode() === "preview"}
            ref={container}
          />
          <Show when={active() && effectiveMdMode() !== "code"}>
            <div class="remote-md-preview" aria-label={zh.ariaLabel5}>
              <div class="remote-md-preview-inner">
                <MarkdownMessage
                  text={mdContent()}
                  onOpenFile={(raw) => void openByRawPath(raw)}
                />
              </div>
            </div>
          </Show>
        </div>
      </section>

      <Show when={rowMenu()}>
        {(menu) => (
          <div
            class="remote-context-menu"
            role="menu"
            style={{ left: `${menu().x}px`, top: `${menu().y}px` }}
          >
            <Show when={menu().directory}>
              <button
                type="button"
                role="menuitem"
                class="remote-ctx-item"
                onClick={() => {
                  const target = menu();
                  setRowMenu(null);
                  showAction({ kind: "create", path: target.path, directory: false });
                }}
              >
                <FilePlus size={13} />
                <span>{t.newFile}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="remote-ctx-item"
                onClick={() => {
                  const target = menu();
                  setRowMenu(null);
                  showAction({ kind: "create", path: target.path, directory: true });
                }}
              >
                <FolderPlus size={13} />
                <span>{t.newFolder}</span>
              </button>
              <div class="remote-ctx-sep" role="separator" />
            </Show>
            <button
              type="button"
              role="menuitem"
              class="remote-ctx-item"
              onClick={() => {
                const target = menu();
                setRowMenu(null);
                emitCitation(citationItems(target).map((item) => formatFileCitation(item.path)).join(" "));
              }}
            >
              <AtSign size={13} />
              <span>{zh.span4}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="remote-ctx-item"
              onClick={() => {
                const target = menu();
                setRowMenu(null);
                void openExternal(target.path);
              }}
            >
              <ExternalLink size={13} />
              <span>{commonText.openInExternalEditor}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="remote-ctx-item"
              onClick={() => {
                const target = menu();
                setRowMenu(null);
                void revealPath(target.path);
              }}
            >
              <FolderOpen size={13} />
              <span>{commonText.revealInFileManager}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="remote-ctx-item"
              onClick={() => {
                const target = menu();
                setRowMenu(null);
                void copyText(target.path).then((ok) => {
                  if (ok) flashHint(zh.text);
                });
              }}
            >
              <Copy size={13} />
              <span>{zh.title7}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="remote-ctx-item"
              onClick={() => {
                const target = menu();
                setRowMenu(null);
                const full = toFullProjectPath(props.project, target.path);
                void copyText(full).then((ok) => {
                  if (ok) flashHint(zh.text2);
                });
              }}
            >
              <Copy size={13} />
              <span>{zh.span5}</span>
            </button>
            <div class="remote-ctx-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              class="remote-ctx-item"
              onClick={() => {
                const target = menu();
                setRowMenu(null);
                showAction({
                  kind: "rename",
                  path: target.parent,
                  directory: target.directory,
                  name: target.name,
                });
              }}
            >
              <Pencil size={13} />
              <span>{commonText.rename}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="remote-ctx-item danger"
              onClick={() => {
                const target = menu();
                setRowMenu(null);
                showAction({
                  kind: "delete",
                  path: target.parent,
                  directory: target.directory,
                  name: target.name,
                });
              }}
            >
              <Trash2 size={13} />
              <span>{commonText.delete}</span>
            </button>
          </div>
        )}
      </Show>

      <Show when={props.visible && props.connected && action()}>
        {(next) => (
          <div
            class="overlay remote-overlay"
            onClick={(e) => {
              if (e.target === e.currentTarget && !mutating()) setAction(undefined);
            }}
          >
            <form
              class="dialog remote-action-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={actionTitle(next())}
              onSubmit={submitAction}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !mutating()) setAction(undefined);
              }}
            >
              <h2>{actionTitle(next())}</h2>
              {(() => {
                const entry = next();
                return entry.kind === "delete" ? (
                  <>
                    <p>{t.confirmDelete(entry.name, entry.directory)}</p>
                    <Show
                      when={tabs().some(
                        (tab) => dirty().has(tab) && inEntry(tab.path, join(entry.path, entry.name)),
                      )}
                    >
                      <p class="remote-action-warn">{t.unsaved}</p>
                    </Show>
                  </>
                ) : (
                  <label>
                    {t.entryName}
                    <input value={name()} autofocus onInput={(e) => setName(e.currentTarget.value)} />
                  </label>
                );
              })()}
              <Show when={actionError()}>
                <p class="notice error" role="alert">
                  {actionError()}
                </p>
              </Show>
              <div class="dialog-buttons">
                <button type="button" class="secondary" disabled={mutating()} onClick={() => setAction(undefined)}>
                  {commonText.cancel}
                </button>
                <button
                  type="submit"
                  class={next().kind === "delete" ? "primary danger-btn" : "primary"}
                  disabled={mutating() || (next().kind !== "delete" && !name().trim())}
                >
                  {next().kind === "create" ? commonText.create : actionTitle(next())}
                </button>
              </div>
            </form>
          </div>
        )}
      </Show>
    </div>
  );
}
