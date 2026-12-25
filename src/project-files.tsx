import { invoke } from "./lib/backend";
import {
  ArrowLeft,
  AtSign,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  ExternalLink,
  Eye,
  FileCode,
  FilePlus,
  FileWarning,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Globe,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-solid";
import type { editor } from "monaco-editor";
import { For, Show, batch, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { Dynamic } from "solid-js/web";
import { askConfirm } from "./components/ConfirmDialog";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuEntry } from "./components/ContextMenu";
import { FileTypeIcon } from "./components/FileTypeIcon";
import type { LightboxItem } from "./components/LightboxModal";
import type { MermaidBlockLabels } from "./components/MermaidBlock";
import { BINARY_PREVIEW_MAX_BYTES, defaultPreviewRegistry } from "./components/previewers";
import { ResizeHandle } from "./components/ResizeHandle";
import { WorkspaceSearchPanel } from "./components/WorkspaceSearchPanel";
import { Button, EmptyState, ICON_SIZE } from "./components/ui";
import { commonText, editorText as t } from "./locales/zh-CN";
import { resolvedTheme } from "./theme";
import "./project-files.css";
import { projectFilesText as zh } from "./locales/zh-CN";
import { copyText } from "./lib/clipboard";
import { formatFileCitation } from "./lib/droppedFiles";
import { reorderTabs, selectTreeItems, uncoveredTreeItems, type TreeItem } from "./lib/fileTreeSelection";
import type { PreviewFileDescriptor, PreviewMatchResult, Previewer } from "./lib/previewRegistry";
import { workspaceSearchColumns } from "./lib/workspaceSearch";
import {
  applySidebarModeRequest,
  createInitialProjectFilesSearchLayoutState,
  onOpenFileInLayout,
  onRevealDirectoryInLayout,
  resolveProjectFilesPaneVisibility,
  returnToCompactSidebar,
  selectSidebarMode,
  showCompactEditor,
  type ProjectFilesSidebarMode,
  type ProjectFilesSidebarModeRequest,
} from "./lib/projectFilesSearchState";
import { toProjectRelativePath } from "./lib/paths";
import { buildMonacoEditorOptions, type CodeFontSettings } from "./lib/editorTerminalSettings";
import {
  buildMonacoThemeData,
  detectDocumentThemePolarity,
  observeRootThemeChanges,
  readHostThemeTokens,
  serializeThemeKey,
  type ThemePolarity,
} from "./lib/editorThemeSync";
import { buildWorkspaceRootEntries, resolveWorkspaceTargetPath } from "./lib/workspaces";

type Entry = { name: string; directory: boolean };
type Directory = { entries?: Entry[]; loading?: boolean; error?: string };
type ProjectBinaryFile = {
  path: string;
  base64: string;
  sizeBytes: number;
  tooLarge: boolean;
  mimeType: string;
};

type TabViewMode = "code" | "split" | "preview";

type Tab = {
  key: string;
  rootPath: string;
  path: string;
  kind: "text" | "binary";
  /** 文本 Tab 专属字段 */
  saved?: string;
  model?: editor.ITextModel;
  listener?: { dispose(): void };
  view?: editor.ICodeEditorViewState | null;
  sizeBytes?: number;
  /** 二进制预览 Tab 专属字段 */
  binaryUrl?: string | null;
  binaryData?: Uint8Array | null;
  binaryTooLarge?: boolean;
  binarySizeBytes?: number;
  mimeType?: string;
};
type Action = { rootPath: string; directory: boolean; path: string } & (
  | { kind: "create" }
  | { kind: "delete" | "rename"; name: string }
);
type RowMenuState = ContextMenuAnchor & {
  key: string;
  rootPath: string;
  path: string;
  parent: string;
  name: string;
  directory: boolean;
};

type FileLocation = {
  /** The path, separate from any line or column information. */
  path: string;
  rootPath?: string;
  startLine?: number;
  endLine?: number;
  column?: number;
  /** Search results use the exact project-relative backend path and a 1-based Unicode scalar column. */
  searchMatch?: { literal?: string };
};

export type OpenFileRequest = FileLocation & {
  host?: string;
  project?: string;
  /** Reveal an already checked project-relative directory instead of reading it as a file. */
  directory?: boolean;
  nonce: number;
};

export type ProjectCodeSelection = {
  path: string;
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
  text: string;
  unsaved: boolean;
};

export type { ProjectFilesSidebarMode, ProjectFilesSidebarModeRequest };

export type ProjectFilesProps = {
  host: string;
  project: string;
  roots?: readonly string[];
  visible: boolean;
  connected: boolean;
  openFileRequest?: OpenFileRequest | null;
  sidebarModeRequest?: { mode: "tree" | "search"; nonce: number } | null;
  onCiteSelections?: (citations: string[]) => void;
  onCiteSelectedCode?: (snippets: ProjectCodeSelection[]) => void;
  onRevealInExplorer?: (path: string) => void;
  onOpenInExternalEditor?: (path: string, line?: number) => void;
  onPreviewHtml?: (path: string) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  mermaidLabels?: MermaidBlockLabels;
  codeFont?: Partial<CodeFontSettings>;
  closeActiveTabSeq?: number;
};

const EXPLORER_WIDTH_KEY = "ag-explorer-width";
const EXPLORER_DEFAULT_WIDTH = 232;
const EXPLORER_MIN_WIDTH = 196;
const EXPLORER_MAX_WIDTH = 420;

const editorModule = () => import("./monaco");
export type MonacoApi = Awaited<ReturnType<typeof editorModule>>["monaco"];

let monacoThemesInitialized = false;
let activeMonacoApi: MonacoApi | undefined;
let lastAppliedMonacoThemeKey = "";
let monacoThemeSyncRefs = 0;
let hasExternalThemeSyncCaller = false;
let stopMonacoRootObserver: (() => void) | undefined;

function applyMonacoHostThemes(
  monaco: MonacoApi,
  options?: { modeHint?: ThemePolarity; applySetTheme?: boolean },
): "ag-dark" | "ag-light" {
  activeMonacoApi = monaco;
  const mode = detectDocumentThemePolarity(options?.modeHint ?? untrack(resolvedTheme));
  const activeThemeName = mode === "dark" ? "ag-dark" : "ag-light";
  const activeData = buildMonacoThemeData(mode, readHostThemeTokens());

  if (!monacoThemesInitialized) {
    // 首次注册时补充对侧极性的默认主题，避免切极性瞬间闪烁
    const oppositeMode: ThemePolarity = mode === "dark" ? "light" : "dark";
    const oppositeThemeName = oppositeMode === "dark" ? "ag-dark" : "ag-light";
    monaco.editor.defineTheme(oppositeThemeName, buildMonacoThemeData(oppositeMode));
    monacoThemesInitialized = true;
  }

  const nextKey = `${activeThemeName}:${serializeThemeKey(activeData)}`;
  if (nextKey !== lastAppliedMonacoThemeKey) {
    monaco.editor.defineTheme(activeThemeName, activeData);
    lastAppliedMonacoThemeKey = nextKey;
    if (options?.applySetTheme !== false) {
      monaco.editor.setTheme(activeThemeName);
    }
  }

  return activeThemeName;
}

function ensureGlobalMonacoThemeObserver() {
  if (stopMonacoRootObserver) return;
  stopMonacoRootObserver = observeRootThemeChanges(() => {
    if (!activeMonacoApi) return;
    applyMonacoHostThemes(activeMonacoApi, { applySetTheme: true });
  });
}

function teardownGlobalMonacoThemeObserverIfUnused() {
  if (monacoThemeSyncRefs === 0 && !hasExternalThemeSyncCaller && stopMonacoRootObserver) {
    stopMonacoRootObserver();
    stopMonacoRootObserver = undefined;
  }
}

export function retainMonacoThemeSync(monaco: MonacoApi): () => void {
  applyMonacoHostThemes(monaco, { applySetTheme: false });
  monacoThemeSyncRefs += 1;
  ensureGlobalMonacoThemeObserver();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    monacoThemeSyncRefs = Math.max(0, monacoThemeSyncRefs - 1);
    teardownGlobalMonacoThemeObserverIfUnused();
  };
}

export function ensureMonacoThemes(monaco: MonacoApi) {
  hasExternalThemeSyncCaller = true;
  applyMonacoHostThemes(monaco, { applySetTheme: monacoThemesInitialized });
  ensureGlobalMonacoThemeObserver();
}

function readExplorerWidth(): number {
  try {
    const raw = Number(localStorage.getItem(EXPLORER_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= 150 && raw <= EXPLORER_MAX_WIDTH) {
      return Math.max(EXPLORER_MIN_WIDTH, Math.round(raw));
    }
  } catch {
    // Ignore storage read errors
  }
  return EXPLORER_DEFAULT_WIDTH;
}

const join = (parent: string, name: string) => (parent ? parent + "/" + name : name);
const scopedKey = (rootPath: string, relPath: string) => `${rootPath}\0${relPath}`;
const parseScopedKey = (key: string): { rootPath: string; relPath: string } => {
  const sep = key.indexOf("\0");
  if (sep < 0) return { rootPath: "", relPath: key };
  return { rootPath: key.slice(0, sep), relPath: key.slice(sep + 1) };
};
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
const actionTitle = (action: Action) =>
  action.kind === "rename" ? commonText.rename : action.kind === "delete" ? commonText.delete : action.directory ? t.newFolder : t.newFile;
const describeError = (message: string, error: unknown) => `${message}：${t.errors[String(error)] ?? String(error)}`;

const utf8Encoder = new TextEncoder();
const measureUtf8Bytes = (text: string) => utf8Encoder.encode(text).byteLength;

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const clean = base64.replace(/\s+/g, "");
  if (!clean) return new Uint8Array(new ArrayBuffer(0));
  const binary = atob(clean);
  const len = binary.length;
  const buffer = new ArrayBuffer(len);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function createBinaryBlobUrl(base64: string, mimeType: string): { bytes: Uint8Array<ArrayBuffer>; url: string } {
  const bytes = decodeBase64ToBytes(base64);
  const blob = new Blob([bytes], { type: mimeType || "application/octet-stream" });
  return { bytes, url: URL.createObjectURL(blob) };
}

function revokeTabBinaryUrl(tab: Tab) {
  if (tab.binaryUrl) {
    URL.revokeObjectURL(tab.binaryUrl);
    tab.binaryUrl = null;
  }
  tab.binaryData = null;
}

function formatByteSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}


export default function ProjectFiles(props: ProjectFilesProps) {
  const rootEntries = createMemo(() =>
    buildWorkspaceRootEntries(
      props.roots && props.roots.length > 0 ? props.roots : props.project ? [props.project] : [],
    ),
  );
  const rootPaths = createMemo(() => rootEntries().map((entry) => entry.path));
  const rootLabelMap = createMemo(() => new Map(rootEntries().map((entry) => [entry.path, entry.label])));
  const isMultiRoot = () => rootEntries().length > 1;
  const labelForRoot = (rootPath: string) => rootLabelMap().get(rootPath) ?? filename(rootPath);
  const displayRelPath = (rootPath: string, relPath: string) => {
    if (!isMultiRoot()) return relPath;
    const label = labelForRoot(rootPath);
    return relPath ? `${label}/${relPath}` : label;
  };

  const [dirs, setDirs] = createStore<Record<string, Directory | undefined>>({});
  const [expanded, setExpanded] = createSignal(new Set<string>());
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
  const [tabViewModes, setTabViewModes] = createSignal<Record<string, TabViewMode>>({});
  const [activeContent, setActiveContent] = createSignal("");
  const [rowMenu, setRowMenu] = createSignal<RowMenuState | null>(null);
  const [directoryRevealPath, setDirectoryRevealPath] = createSignal<string>();
  const [workbenchWidth, setWorkbenchWidth] = createSignal(0);
  const [searchLayout, setSearchLayout] = createSignal(createInitialProjectFilesSearchLayoutState("tree"));
  const [searchMounted, setSearchMounted] = createSignal(false);

  const sidebarMode = () => searchLayout().sidebarMode;
  const paneVisibility = createMemo(() => resolveProjectFilesPaneVisibility(searchLayout(), workbenchWidth()));

  const requests = new Map<string, symbol>();
  const reads = new Map<string, Promise<Tab | undefined>>();
  let workbenchRef!: HTMLDivElement;
  let tree!: HTMLDivElement;
  let container!: HTMLDivElement;
  let instance: editor.IStandaloneCodeEditor | undefined;
  let loadedMonaco: MonacoApi | undefined;
  let releaseMonacoThemeSync: (() => void) | undefined;
  let highlightDecorations: editor.IEditorDecorationsCollection | undefined;
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  let current: Tab | undefined;
  let alive = true;
  let connection = 0;
  let openIntent = 0;
  let lastHandledNonce: number | undefined;

  function captureConnection() {
    const generation = connection;
    const { host, project } = props;
    return () => alive && props.connected && connection === generation && props.host === host && props.project === project;
  }

  function startOpenIntent(request?: OpenFileRequest) {
    const intent = ++openIntent;
    const sameConnection = captureConnection();
    return () => sameConnection() && intent === openIntent && (!request || props.openFileRequest?.nonce === request.nonce);
  }

  function buildTabFileDescriptor(tab: Tab): PreviewFileDescriptor {
    return {
      path: tab.path,
      name: filename(tab.path),
      sizeBytes: tab.kind === "binary" ? tab.binarySizeBytes : tab.sizeBytes,
      mimeType: tab.mimeType,
      isBinary: tab.kind === "binary",
    };
  }

  function matchTabPreviewer(tab: Tab): PreviewMatchResult {
    return defaultPreviewRegistry.match(buildTabFileDescriptor(tab));
  }

  function resolveTabViewMode(tab: Tab, previewer: Previewer | null): TabViewMode {
    if (tab.kind === "binary") return "preview";
    if (!previewer) return "code";
    if (previewer.binary) return "preview";
    const stored = tabViewModes()[tab.key];
    if (stored) {
      if (stored === "split" && !previewer.supportsSplit) return "preview";
      return stored;
    }
    return previewer.defaultMode;
  }

  function setTabViewMode(tabKey: string, mode: TabViewMode) {
    setTabViewModes((old) => (old[tabKey] === mode ? old : { ...old, [tabKey]: mode }));
  }

  function setActiveViewMode(mode: TabViewMode) {
    const tab = active();
    if (!tab || tab.kind === "binary") return;
    setTabViewMode(tab.key, mode);
  }

  const activePreviewMatch = createMemo<PreviewMatchResult | null>(() => {
    const tab = active();
    if (!tab) return null;
    return matchTabPreviewer(tab);
  });

  const activePreviewer = createMemo<Previewer | null>(() => {
    const tab = active();
    if (!tab) return null;
    if (tab.kind === "binary" && tab.binaryTooLarge) return null;
    return activePreviewMatch()?.previewer ?? null;
  });

  const activeIsBinary = createMemo(() => active()?.kind === "binary");

  const activeIsHtml = createMemo(() => {
    const tab = active();
    return tab ? /\.html?$/i.test(tab.path) : false;
  });

  const effectiveViewMode = createMemo<TabViewMode>(() => {
    const tab = active();
    if (!tab) return "code";
    return resolveTabViewMode(tab, activePreviewer());
  });

  const activeFileDescriptor = createMemo<PreviewFileDescriptor | null>(() => {
    const tab = active();
    return tab ? buildTabFileDescriptor(tab) : null;
  });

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

  const callRoot = <T,>(rootPath: string, cmd: string, args: object) =>
    invoke<T>(cmd, { host: props.host, project: rootPath, ...args });
  const dirKey = (rootPath: string, relPath: string) => "/" + scopedKey(rootPath, relPath);
  const directoryAt = (rootPath: string, relPath: string) => dirs[dirKey(rootPath, relPath)];
  const children = (rootPath: string, relPath: string) => directoryAt(rootPath, relPath)?.entries ?? [];
  const awaiting = (key: string, value: boolean) =>
    setBusy((old) => {
      const next = new Set(old);
      if (value) next.add(key);
      else next.delete(key);
      return next;
    });

  async function list(rootPath: string, relPath: string) {
    const key = scopedKey(rootPath, relPath);
    const storeKey = dirKey(rootPath, relPath);
    const token = Symbol();
    requests.set(key, token);
    setDirs(storeKey, { entries: directoryAt(rootPath, relPath)?.entries, loading: true, error: undefined });
    try {
      const entries = await callRoot<Entry[]>(rootPath, "list_project_dir", { path: relPath });
      if (requests.get(key) === token) setDirs(storeKey, { entries, loading: false });
    } catch (err) {
      if (requests.get(key) === token) setDirs(storeKey, { loading: false, error: describeError(t.listError, err) });
    } finally {
      if (requests.get(key) === token) requests.delete(key);
    }
  }

  function refresh() {
    const currentExpanded = expanded();
    for (const key of currentExpanded) {
      const { rootPath, relPath } = parseScopedKey(key);
      if (rootPath && rootPaths().includes(rootPath)) {
        void list(rootPath, relPath);
      }
    }
  }

  createEffect(() => {
    const roots = rootPaths();
    if (props.connected) {
      untrack(() => {
        const nextExpanded = new Set(expanded());
        let added = false;
        for (const rootPath of roots) {
          const rootKey = scopedKey(rootPath, "");
          if (!nextExpanded.has(rootKey)) {
            nextExpanded.add(rootKey);
            added = true;
          }
          if (!directoryAt(rootPath, "")?.entries && !directoryAt(rootPath, "")?.loading) {
            void list(rootPath, "");
          }
        }
        if (added) setExpanded(nextExpanded);
      });
    } else {
      connection++;
      requests.clear();
      for (const key of reads.keys()) awaiting(key, false);
      reads.clear();
      setExpanded(new Set<string>());
      setTreeSelection([]);
      treeAnchor = undefined;
      untrack(() => {
        for (const key of Object.keys(dirs)) setDirs(key, undefined);
      });
    }
  });

  function toggle(rootPath: string, relPath: string, isOpen: boolean) {
    const key = scopedKey(rootPath, relPath);
    setExpanded((old) => {
      const next = new Set(old);
      if (isOpen) next.delete(key);
      else next.add(key);
      return next;
    });
    if (!isOpen && !directoryAt(rootPath, relPath)?.entries && !directoryAt(rootPath, relPath)?.loading) {
      void list(rootPath, relPath);
    }
  }

  function emitCitation(citation: string) {
    if (props.onCiteSelections) {
      props.onCiteSelections([citation]);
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
    const citedPath = displayRelPath(tab.rootPath, tab.path);
    if (tab.kind === "text" && tab.model && effectiveViewMode() !== "preview" && instance?.getModel() === tab.model) {
      const sel = instance.getSelection();
      if (sel && !sel.isEmpty()) {
        const startLine = sel.startLineNumber;
        const endLine = sel.endColumn === 1 && sel.endLineNumber > startLine ? sel.endLineNumber - 1 : sel.endLineNumber;
        const citation = startLine === endLine ? `@${citedPath}#L${startLine}` : `@${citedPath}#L${startLine}-L${endLine}`;
        emitCitation(citation);
        return;
      }
      const pos = instance.getPosition();
      if (pos) {
        emitCitation(`@${citedPath}#L${pos.lineNumber}`);
        return;
      }
    }
    emitCitation(`@${citedPath}`);
  }

  function citeSelectedCode() {
    const tab = active();
    const model = instance?.getModel();
    if (!tab || tab.kind !== "text" || !tab.model || model !== tab.model || !props.onCiteSelectedCode) return;
    const selections = (instance?.getSelections() ?? []).filter((selection) => !selection.isEmpty())
      .sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn);
    if (!selections.length) {
      citeCurrentEditorSelection();
      return;
    }
    const citedPath = displayRelPath(tab.rootPath, tab.path);
    props.onCiteSelectedCode(selections.map((selection) => ({
      path: citedPath,
      startLine: selection.startLineNumber,
      endLine: selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
        ? selection.endLineNumber - 1 : selection.endLineNumber,
      startColumn: selection.startColumn,
      endColumn: selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber
        ? model.getLineMaxColumn(selection.endLineNumber - 1) : selection.endColumn,
      text: model.getValueInRange(selection),
      unsaved: dirty().has(tab),
    })));
  }

  async function revealPath(rootPath: string, relPath: string) {
    const full = toFullProjectPath(rootPath, relPath);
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

  async function openExternal(rootPath: string, relPath: string, line?: number) {
    const full = toFullProjectPath(rootPath, relPath);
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

  const monacoTypography = createMemo(() => buildMonacoEditorOptions(props.codeFont));

  async function startEditor() {
    const { monaco } = await editorModule();
    if (!alive) return monaco;
    if (!releaseMonacoThemeSync) {
      releaseMonacoThemeSync = retainMonacoThemeSync(monaco);
    }
    const themeName = applyMonacoHostThemes(monaco, {
      modeHint: untrack(resolvedTheme),
      applySetTheme: false,
    });
    loadedMonaco = monaco;
    if (alive && !instance) {
      const typography = untrack(monacoTypography);
      instance = monaco.editor.create(container, {
        model: null,
        theme: themeName,
        automaticLayout: true,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        fontFamily: typography.fontFamily,
        fontSize: typography.fontSize,
        lineHeight: typography.lineHeight,
        fontLigatures: typography.fontLigatures,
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
    const mode = resolvedTheme();
    if (!editorReady() || !loadedMonaco) return;
    const monaco = loadedMonaco;
    const rafId = requestAnimationFrame(() => {
      if (alive) {
        applyMonacoHostThemes(monaco, { modeHint: mode, applySetTheme: true });
      }
    });
    onCleanup(() => cancelAnimationFrame(rafId));
  });

  createEffect(() => {
    const typography = monacoTypography();
    if (!editorReady() || !instance || !loadedMonaco) return;
    instance.updateOptions(typography);
    try {
      loadedMonaco.editor.remeasureFonts();
    } catch {
      // Ignore font measurement errors in headless environments
    }
  });

  createEffect(() => {
    if (!editorReady() || !instance) return;
    const next = active();
    if (current !== next) {
      if (current?.kind === "text" && current.model) current.view = instance.saveViewState();
      highlightDecorations?.clear();
      instance.setModel(next?.kind === "text" ? (next.model ?? null) : null);
      if (next?.kind === "text" && next.model && next.view) instance.restoreViewState(next.view);
      current = next;
    }
  });

  // 同步文本预览内容（切入预览/分屏或切换 Tab 时立即同步最新文本，纯源码编辑时不额外拷贝）
  createEffect(() => {
    const next = active();
    const mode = effectiveViewMode();
    if (next?.kind === "text" && next.model && mode !== "code") {
      setActiveContent(next.model.getValue());
    } else if (!next || next.kind !== "text") {
      setActiveContent("");
    }
  });

  // Relayout Monaco when toggling preview modes, compact editor visibility, or becoming visible
  createEffect(() => {
    const mode = effectiveViewMode();
    const isVis = props.visible && paneVisibility().showEditor;
    const tab = active();
    if (isVis && tab && tab.kind === "text" && mode !== "preview" && instance) {
      requestAnimationFrame(() => instance?.layout());
    }
  });

  function measureWorkbenchWidth() {
    if (!workbenchRef) return;
    const width = workbenchRef.getBoundingClientRect().width || workbenchRef.clientWidth;
    if (width > 0) setWorkbenchWidth(Math.round(width));
  }

  onMount(() => {
    measureWorkbenchWidth();
    if (typeof ResizeObserver !== "undefined" && workbenchRef) {
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? workbenchRef.clientWidth;
        if (width > 0) setWorkbenchWidth(Math.round(width));
      });
      observer.observe(workbenchRef);
      onCleanup(() => observer.disconnect());
    }
  });

  createEffect(() => {
    if (!props.visible || !props.connected) return;
    const frame = requestAnimationFrame(() => measureWorkbenchWidth());
    onCleanup(() => cancelAnimationFrame(frame));
  });

  createEffect(() => {
    const req = props.sidebarModeRequest;
    if (!req) return;
    setSearchLayout((prev) => applySidebarModeRequest(prev, req));
  });

  createEffect(() => {
    if (sidebarMode() === "search" && !untrack(searchMounted)) {
      setSearchMounted(true);
    }
  });

  function ensureCodeVisibleForLine(tab: Tab) {
    if (tab.kind !== "text") return;
    const previewer = matchTabPreviewer(tab).previewer;
    const currentMode = resolveTabViewMode(tab, previewer);
    if (currentMode === "preview") {
      setTabViewMode(tab.key, previewer?.supportsSplit ? "split" : "code");
    }
  }

  function activate(tab: Tab, stillCurrent: () => boolean, location?: FileLocation) {
    if (!stillCurrent() || !tabs().includes(tab)) return;
    const focus = props.visible && paneVisibility().showEditor;
    batch(() => {
      if (location?.startLine !== undefined) {
        ensureCodeVisibleForLine(tab);
      }
      setActive(tab);
    });
    if (tab.kind !== "text" || !tab.model) return;
    if (!focus && location?.startLine === undefined) return;

    requestAnimationFrame(() => {
      // The active-tab effect owns model changes and view-state restoration.
      if (!stillCurrent() || active() !== tab || !instance || instance.getModel() !== tab.model) return;
      if (location) revealAndHighlight(instance, tab, location);
      if (focus && props.visible && paneVisibility().showEditor && effectiveViewMode() !== "preview") instance.focus();
    });
  }

  function updateDirty(tab: Tab) {
    if (tab.kind !== "text" || !tab.model) return;
    setDirty((old) => {
      const next = new Set(old);
      if (value(tab) !== (tab.saved ?? "")) next.add(tab);
      else next.delete(tab);
      return next;
    });
  }

  // Monaco's TextDefined preference preserves the buffer's EOL and the second argument its BOM.
  const editorTextPreference = 0;
  const value = (tab: Tab) => (tab.model ? tab.model.getValue(editorTextPreference, true) : "");

  function makeTab(
    monaco: Awaited<ReturnType<typeof startEditor>>,
    rootPath: string,
    path: string,
    content: string,
    saved = content,
    sizeBytes = measureUtf8Bytes(content),
  ): Tab {
    const uri = monaco.Uri.from({
      scheme: "ssh",
      authority: encodeURIComponent(props.host),
      path: toMonacoPath(rootPath, path),
    });
    const existingModel = monaco.editor.getModel(uri);
    const model = existingModel ?? monaco.editor.createModel(content, undefined, uri);
    if (existingModel && existingModel.getValue() !== content) {
      existingModel.setValue(content);
    }
    const key = scopedKey(rootPath, path);
    const tab: Tab = {
      key,
      rootPath,
      path,
      kind: "text",
      model,
      saved,
      sizeBytes,
      listener: model.onDidChangeContent(() => {
        updateDirty(tab);
        if (untrack(active) === tab && untrack(effectiveViewMode) !== "code" && tab.model) {
          setActiveContent(tab.model.getValue());
        }
      }),
    };
    return tab;
  }

  function makeBinaryTab(rootPath: string, path: string, payload: ProjectBinaryFile): Tab {
    const key = scopedKey(rootPath, path);
    if (payload.tooLarge) {
      return {
        key,
        rootPath,
        path,
        kind: "binary",
        binaryUrl: null,
        binaryData: null,
        binaryTooLarge: true,
        binarySizeBytes: payload.sizeBytes,
        mimeType: payload.mimeType,
      };
    }
    const { bytes, url } = createBinaryBlobUrl(payload.base64, payload.mimeType);
    return {
      key,
      rootPath,
      path,
      kind: "binary",
      binaryUrl: url,
      binaryData: bytes,
      binaryTooLarge: false,
      binarySizeBytes: payload.sizeBytes,
      mimeType: payload.mimeType,
    };
  }

  function loadTab(rootPath: string, path: string): Promise<Tab | undefined> {
    const key = scopedKey(rootPath, path);
    const existing = tabs().find((tab) => tab.key === key);
    if (existing) return Promise.resolve(existing);
    const inFlight = reads.get(key);
    if (inFlight) return inFlight;

    // Share only the read/model creation, not the caller's navigation intent.
    const sameConnection = captureConnection();
    const preMatch = defaultPreviewRegistry.match({ path });
    const wantsBinary = Boolean(preMatch.previewer?.binary);
    awaiting(key, true);

    const read: Promise<Tab | undefined> = wantsBinary
      ? callRoot<ProjectBinaryFile>(rootPath, "read_project_file_binary", {
          path,
          maxBytes: preMatch.previewer?.maxBytes ?? BINARY_PREVIEW_MAX_BYTES,
        })
          .then((payload) => {
            if (!sameConnection()) return;
            const already = tabs().find((tab) => tab.key === key);
            if (already) return already;
            const tab = makeBinaryTab(rootPath, path, payload);
            setTabs((old) => [...old, tab]);
            return tab;
          })
          .finally(() => {
            if (reads.get(key) !== read) return;
            reads.delete(key);
            if (alive) awaiting(key, false);
          })
      : callRoot<string>(rootPath, "read_project_file", { path })
          .then(async (content) => {
            if (!sameConnection()) return;
            const monaco = await startEditor();
            if (!sameConnection()) return;
            const already = tabs().find((tab) => tab.key === key);
            if (already) return already;
            const tab = makeTab(monaco, rootPath, path, content);
            setTabs((old) => [...old, tab]);
            return tab;
          })
          .finally(() => {
            if (reads.get(key) !== read) return;
            reads.delete(key);
            if (alive) awaiting(key, false);
          });
    reads.set(key, read);
    return read;
  }

  async function reloadTab(tab: Tab) {
    if (!props.connected || busy().has(tab.key) || mutating()) return;
    const sameConnection = captureConnection();
    setError("");
    if (tab.kind === "text") {
      if (!tab.model) return;
      if (dirty().has(tab)) {
        setActiveContent(tab.model.getValue());
        return;
      }
      awaiting(tab.key, true);
      try {
        const content = await callRoot<string>(tab.rootPath, "read_project_file", { path: tab.path });
        if (!sameConnection() || !tabs().includes(tab) || !tab.model) return;
        tab.saved = content;
        tab.sizeBytes = measureUtf8Bytes(content);
        if (tab.model.getValue() !== content) {
          tab.model.setValue(content);
        }
        updateDirty(tab);
        if (active() === tab) {
          setActiveContent(content);
        }
      } catch (err) {
        if (sameConnection()) setError(describeError(t.openError, err));
      } finally {
        if (alive) awaiting(tab.key, false);
      }
      return;
    }

    awaiting(tab.key, true);
    try {
      const preMatch = defaultPreviewRegistry.match({ path: tab.path });
      const payload = await callRoot<ProjectBinaryFile>(tab.rootPath, "read_project_file_binary", {
        path: tab.path,
        maxBytes: preMatch.previewer?.maxBytes ?? BINARY_PREVIEW_MAX_BYTES,
      });
      if (!sameConnection() || !tabs().includes(tab)) return;
      const refreshed = makeBinaryTab(tab.rootPath, tab.path, payload);
      batch(() => {
        setTabs((old) => old.map((item) => (item === tab ? refreshed : item)));
        if (active() === tab) setActive(refreshed);
      });
      revokeTabBinaryUrl(tab);
    } catch (err) {
      if (sameConnection()) setError(describeError(t.openError, err));
    } finally {
      if (alive) awaiting(tab.key, false);
    }
  }

  async function open(rootPath: string, location: FileLocation, stillCurrent: () => boolean) {
    if (!stillCurrent()) return;
    setError("");
    let tab: Tab | undefined;
    try {
      tab = await loadTab(rootPath, location.path);
    } catch (err) {
      if (stillCurrent()) setError(describeError(t.openError, err));
      return;
    }
    if (tab) activate(tab, stillCurrent, location);
  }

  function revealAndHighlight(editor: editor.IStandaloneCodeEditor, tab: Tab, location: FileLocation) {
    const { startLine, endLine, column, searchMatch } = location;
    if (!loadedMonaco || startLine === undefined || tab.kind !== "text" || !tab.model) return;
    const maxLine = tab.model.getLineCount();
    const from = Number.isSafeInteger(startLine) ? Math.max(1, Math.min(startLine, maxLine)) : 1;
    const to = endLine !== undefined && Number.isSafeInteger(endLine)
      ? Math.max(from, Math.min(endLine, maxLine)) : from;
    let col = 1;
    let endColumn: number | undefined;
    if (from === startLine) {
      if (searchMatch) {
        // Only select a literal if it still matches at the reported location.
        const line = tab.model.getLineContent(from);
        ({ column: col, endColumn } = workspaceSearchColumns(
          line, column, column === undefined ? undefined : searchMatch.literal,
        ));
      } else if (column !== undefined && Number.isSafeInteger(column)) {
        col = Math.max(1, Math.min(column, tab.model.getLineMaxColumn(from)));
      }
    }

    ensureCodeVisibleForLine(tab);
    editor.layout();
    if (endColumn !== undefined) {
      const range = new loadedMonaco.Range(from, col, from, endColumn);
      editor.setSelection(range);
      editor.revealRangeInCenter(range);
    } else {
      editor.setPosition({ lineNumber: from, column: col });
      editor.revealLineInCenter(from);
    }

    highlightDecorations?.clear();
    highlightDecorations = editor.createDecorationsCollection([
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
    highlightTimer = setTimeout(() => highlightDecorations?.clear(), 2400);
  }

  function openLocation(location: FileLocation, stillCurrent = startOpenIntent()) {
    const roots = rootPaths();
    // Search paths are already project-relative; do not trim or reinterpret their filenames.
    if (location.searchMatch) {
      const targetRoot = location.rootPath && roots.includes(location.rootPath) ? location.rootPath : props.project;
      void open(targetRoot, { ...location, rootPath: targetRoot }, stillCurrent);
      return;
    }
    const resolved =
      roots.length > 1 || location.rootPath
        ? resolveWorkspaceTargetPath(roots, location.path, location.rootPath)
        : (() => {
            const rel = toProjectRelativePath(props.project, location.path);
            return rel ? { rootPath: props.project, relativePath: rel, rootLabel: labelForRoot(props.project) } : null;
          })();
    if (!resolved) {
      if (stillCurrent()) setError(zh.openByRawPath(location.path));
      return;
    }
    void open(resolved.rootPath, { ...location, path: resolved.relativePath, rootPath: resolved.rootPath }, stillCurrent);
  }

  async function revealDirectory(rootPath: string, relPath: string, stillCurrent: () => boolean) {
    const segments = relPath.split("/").filter(Boolean);
    const ancestors: string[] = [];
    let acc = "";
    for (const segment of segments) {
      acc = join(acc, segment);
      ancestors.push(acc);
    }
    setFilter("");
    setExpanded((old) => new Set([...old, scopedKey(rootPath, ""), ...ancestors.map((a) => scopedKey(rootPath, a))]));
    for (const path of ["", ...ancestors]) {
      if (!directoryAt(rootPath, path)?.entries && !directoryAt(rootPath, path)?.loading) await list(rootPath, path);
      if (!stillCurrent()) return;
    }
    const targetKey = scopedKey(rootPath, relPath);
    setTreeSelection([{ path: targetKey, directory: true }]);
    treeAnchor = targetKey;
    setDirectoryRevealPath(targetKey);
  }

  function handleSearchOpenMatch(
    path: string,
    line: number,
    column: number,
    literal?: string,
    rootPath?: string,
  ) {
    const stillCurrent = startOpenIntent();
    setSearchLayout((prev) => onOpenFileInLayout(prev, "search", paneVisibility().compact));
    openLocation(
      {
        path,
        rootPath,
        startLine: line,
        column,
        searchMatch: { literal },
      },
      stillCurrent,
    );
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
      const stillCurrent = startOpenIntent(req);
      if (req.directory) {
        setSearchLayout((prev) => onRevealDirectoryInLayout(prev));
        const roots = rootPaths();
        const resolved = resolveWorkspaceTargetPath(roots, req.path, req.rootPath);
        const targetRoot = resolved?.rootPath ?? req.rootPath ?? props.project;
        const targetRel = resolved?.relativePath ?? req.path;
        void revealDirectory(targetRoot, targetRel, stillCurrent);
      } else {
        setSearchLayout((prev) =>
          onOpenFileInLayout(prev, req.searchMatch ? "search" : "external", paneVisibility().compact),
        );
        openLocation(req, stillCurrent);
      }
    });
  });

  async function save() {
    const tab = active();
    if (!tab || tab.kind !== "text" || !tab.model || !props.connected || !dirty().has(tab) || busy().has(tab.key) || mutating()) return;
    const content = value(tab);
    setError("");
    awaiting(tab.key, true);
    try {
      await callRoot(tab.rootPath, "save_project_file", { path: tab.path, content, previous: tab.saved ?? "" });
      if (!alive) return;
      tab.saved = content;
      tab.sizeBytes = measureUtf8Bytes(content);
      updateDirty(tab);
    } catch (err) {
      setError(describeError(t.saveError, err));
    } finally {
      awaiting(tab.key, false);
    }
  }

  function disposeTab(tab: Tab) {
    tab.listener?.dispose();
    tab.model?.dispose();
    revokeTabBinaryUrl(tab);
    setDirty((old) => {
      const next = new Set(old);
      next.delete(tab);
      return next;
    });
    setTabViewModes((old) => {
      if (!(tab.key in old)) return old;
      const next = { ...old };
      delete next[tab.key];
      return next;
    });
  }

  async function close(tab: Tab) {
    if (busy().has(tab.key) || mutating()) return;
    startOpenIntent();
    if (dirty().has(tab)) {
      const confirmed = await askConfirm({
        title: t.unsaved,
        message: t.discard(filename(tab.path)),
        confirmLabel: commonText.close,
        tone: "warn",
      });
      if (!confirmed || !alive || busy().has(tab.key) || mutating() || !tabs().includes(tab)) return;
    }
    const old = tabs();
    const next = old.filter((item) => item !== tab);
    setTabs(next);
    if (active() === tab) setActive(next[Math.min(old.indexOf(tab), next.length - 1)]);
    disposeTab(tab);
  }

  let lastCloseTabSeq = untrack(() => props.closeActiveTabSeq ?? 0);
  createEffect(() => {
    const seq = props.closeActiveTabSeq ?? 0;
    if (seq === lastCloseTabSeq) return;
    lastCloseTabSeq = seq;
    if (!untrack(() => props.visible)) return;
    const current = untrack(active);
    if (current) void close(current);
  });

  function showAction(next: Action) {
    setName(next.kind === "rename" ? next.name : "");
    setActionError("");
    setAction(next);
  }

  function clearDirectories(rootPath: string, target: string) {
    for (const key of Object.keys(dirs)) {
      const parsed = parseScopedKey(key.slice(1));
      if (parsed.rootPath === rootPath && inEntry(parsed.relPath, target)) {
        requests.delete(key.slice(1));
        setDirs(key, undefined);
      }
    }
  }

  async function renameEntry(next: Action, source: string, target: string, entryName: string) {
    if (source === target) return;
    const rootPath = next.rootPath;
    if (tabs().some((tab) => tab.rootPath === rootPath && inEntry(tab.path, target))) throw "entryOpen";
    const movePath = (path: string) => target + path.slice(source.length);
    const moveKey = (key: string) => {
      const parsed = parseScopedKey(key);
      return parsed.rootPath === rootPath && inEntry(parsed.relPath, source)
        ? scopedKey(rootPath, movePath(parsed.relPath))
        : key;
    };
    const oldTabs = tabs().filter((tab) => tab.rootPath === rootPath && inEntry(tab.path, source));
    const hasTextTabs = oldTabs.some((tab) => tab.kind === "text");
    const monaco = hasTextTabs ? (await editorModule()).monaco : undefined;
    await callRoot(rootPath, "rename_project_entry", { path: source, name: entryName, directory: next.directory });
    if (!alive) return;
    if (oldTabs.length) {
      const replacements = new Map<Tab, Tab>();
      for (const tab of oldTabs) {
        const nextPath = movePath(tab.path);
        if (tab.kind === "text" && tab.model && monaco) {
          const renamed = makeTab(monaco, rootPath, nextPath, value(tab), tab.saved ?? "", tab.sizeBytes);
          renamed.view = current === tab ? instance?.saveViewState() : tab.view;
          replacements.set(tab, renamed);
        } else if (tab.kind === "binary") {
          const transferredUrl = tab.binaryUrl ?? null;
          const transferredData = tab.binaryData ?? null;
          // 转移 ObjectURL 所有权到新 Tab，避免后续 disposeTab 误释放仍在使用的 URL
          tab.binaryUrl = null;
          tab.binaryData = null;
          replacements.set(tab, {
            key: scopedKey(rootPath, nextPath),
            rootPath,
            path: nextPath,
            kind: "binary",
            binaryUrl: transferredUrl,
            binaryData: transferredData,
            binaryTooLarge: tab.binaryTooLarge,
            binarySizeBytes: tab.binarySizeBytes,
            mimeType: tab.mimeType,
          });
        }
      }
      batch(() => {
        const selected = active();
        setTabViewModes((old) => {
          let changed = false;
          const nextModes = { ...old };
          for (const [oldTab, newTab] of replacements) {
            if (oldTab.key in nextModes) {
              nextModes[newTab.key] = nextModes[oldTab.key];
              delete nextModes[oldTab.key];
              changed = true;
            }
          }
          return changed ? nextModes : old;
        });
        setTabs((old) => old.map((tab) => replacements.get(tab) ?? tab));
        if (selected && replacements.has(selected)) setActive(replacements.get(selected));
        for (const tab of replacements.values()) updateDirty(tab);
      });
      oldTabs.forEach(disposeTab);
    }
    clearDirectories(rootPath, source);
    clearDirectories(rootPath, target);
    setTreeSelection((items) => items.map((item) => ({ ...item, path: moveKey(item.path) })));
    if (treeAnchor) treeAnchor = moveKey(treeAnchor);
    const moved = [...expanded()].filter((key) => {
      const parsed = parseScopedKey(key);
      return parsed.rootPath === rootPath && inEntry(parsed.relPath, source);
    });
    setExpanded((old) => new Set([...old].map(moveKey)));
    for (const key of moved) {
      const parsed = parseScopedKey(key);
      void list(rootPath, movePath(parsed.relPath));
    }
  }

  async function submitAction(event: SubmitEvent) {
    event.preventDefault();
    const next = action();
    if (!next || mutating()) return;
    const rootPath = next.rootPath;
    const entryName = name();
    const target = join(next.path, next.kind === "create" ? entryName : next.name);
    const affectedKey = (key: string) => {
      const parsed = parseScopedKey(key);
      return parsed.rootPath === rootPath && inEntry(parsed.relPath, target);
    };
    const affectedTab = (tab: Tab) => tab.rootPath === rootPath && inEntry(tab.path, target);
    if (
      next.kind !== "create" &&
      [...busy()].some((key) => {
        const parsed = parseScopedKey(key);
        return (
          parsed.rootPath === rootPath &&
          (inEntry(parsed.relPath, target) ||
            (next.kind === "rename" && inEntry(parsed.relPath, join(next.path, entryName))))
        );
      })
    )
      return;
    const openCreatedFile = next.kind === "create" && !next.directory ? startOpenIntent() : undefined;
    setMutating(true);
    setActionError("");
    try {
      if (next.kind === "rename") {
        await renameEntry(next, target, join(next.path, entryName), entryName);
      } else if (next.kind === "delete") {
        await callRoot(rootPath, "delete_project_entry", { path: target, directory: next.directory });
        const removed = tabs().filter(affectedTab);
        const remaining = tabs().filter((tab) => !affectedTab(tab));
        setTabs(remaining);
        if (active() && affectedTab(active()!)) setActive(remaining.at(-1));
        removed.forEach(disposeTab);
        clearDirectories(rootPath, target);
        setTreeSelection((items) => items.filter((item) => !affectedKey(item.path)));
        if (treeAnchor && affectedKey(treeAnchor)) treeAnchor = undefined;
        setExpanded((old) => new Set([...old].filter((key) => !affectedKey(key))));
      } else {
        await callRoot(rootPath, "create_project_entry", { path: next.path, name: entryName, directory: next.directory });
        setExpanded((old) => new Set([...old, scopedKey(rootPath, next.path)]));
        if (openCreatedFile) {
          setSearchLayout((prev) => onOpenFileInLayout(prev, "tree", paneVisibility().compact));
          await open(rootPath, { path: target, rootPath }, openCreatedFile);
        }
      }
      setAction(undefined);
      void list(rootPath, next.path);
    } catch (err) {
      setActionError(describeError(t.actionError, err));
    } finally {
      setMutating(false);
    }
  }

  function openRowMenu(event: MouseEvent | KeyboardEvent, rootPath: string, entry: Entry, parent: string, path: string) {
    event.preventDefault();
    event.stopPropagation();
    const element = event.currentTarget as HTMLElement;
    const trigger = element.matches("button") ? element : element.querySelector<HTMLElement>(".remote-entry") ?? element;
    const bounds = trigger.getBoundingClientRect();
    const pointer = event instanceof MouseEvent && (event.clientX !== 0 || event.clientY !== 0);
    setRowMenu({
      x: pointer ? event.clientX : bounds.left,
      y: pointer ? event.clientY : bounds.bottom,
      trigger,
      key: scopedKey(rootPath, path),
      rootPath,
      path,
      parent,
      name: entry.name,
      directory: entry.directory,
    });
  }

  const rowMenuItems = createMemo<ContextMenuEntry[]>(() => {
    const target = rowMenu();
    if (!target) return [];
    const actionTarget = { rootPath: target.rootPath, path: target.parent, directory: target.directory, name: target.name };
    const displayPath = displayRelPath(target.rootPath, target.path);
    const entries: ContextMenuEntry[] = target.directory ? [
      { id: "new-file", label: t.newFile, icon: <FilePlus size={ICON_SIZE.xs} />, onSelect: () => showAction({ kind: "create", rootPath: target.rootPath, path: target.path, directory: false }) },
      { id: "new-folder", label: t.newFolder, icon: <FolderPlus size={ICON_SIZE.xs} />, onSelect: () => showAction({ kind: "create", rootPath: target.rootPath, path: target.path, directory: true }) },
      { type: "divider" },
    ] : [];
    return [...entries,
      { id: "cite", label: zh.span4, icon: <AtSign size={ICON_SIZE.xs} />, onSelect: () => emitCitations(citationItems({ path: target.key, directory: target.directory })) },
      { id: "external", label: commonText.openInExternalEditor, icon: <ExternalLink size={ICON_SIZE.xs} />, onSelect: () => void openExternal(target.rootPath, target.path) },
      { id: "reveal", label: commonText.revealInFileManager, icon: <FolderOpen size={ICON_SIZE.xs} />, onSelect: () => void revealPath(target.rootPath, target.path) },
      { id: "copy", label: zh.title7, icon: <Copy size={ICON_SIZE.xs} />, onSelect: () => void copyText(displayPath).then((ok) => { if (ok) flashHint(zh.text); }) },
      { id: "copy-full", label: zh.span5, icon: <Copy size={ICON_SIZE.xs} />, onSelect: () => void copyText(toFullProjectPath(target.rootPath, target.path)).then((ok) => { if (ok) flashHint(zh.text2); }) },
      { type: "divider" },
      { id: "rename", label: commonText.rename, icon: <Pencil size={ICON_SIZE.xs} />, onSelect: () => showAction({ ...actionTarget, kind: "rename" }) },
      { id: "delete", label: commonText.delete, tone: "danger", icon: <Trash2 size={ICON_SIZE.xs} />, onSelect: () => showAction({ ...actionTarget, kind: "delete" }) },
    ];
  });
  createEffect(() => { if (!props.visible || !props.connected) setRowMenu(null); });

  function matches(rootPath: string, parent: string, entry: Entry): boolean {
    const query = filter().trim().toLowerCase();
    return (
      !query ||
      entry.name.toLowerCase().includes(query) ||
      (entry.directory &&
        children(rootPath, join(parent, entry.name)).some((child) =>
          matches(rootPath, join(parent, entry.name), child),
        ))
    );
  }

  function visibleTreeItemsForRoot(rootPath: string, parent = ""): TreeItem[] {
    return children(rootPath, parent).flatMap((entry) => {
      if (!matches(rootPath, parent, entry)) return [];
      const rel = join(parent, entry.name);
      const key = scopedKey(rootPath, rel);
      const open =
        entry.directory &&
        (expanded().has(key) ||
          (!!filter().trim() && children(rootPath, rel).some((child) => matches(rootPath, rel, child))));
      return [{ path: key, directory: entry.directory }, ...(open ? visibleTreeItemsForRoot(rootPath, rel) : [])];
    });
  }

  function visibleTreeItems(): TreeItem[] {
    return rootPaths().flatMap((rootPath) => {
      const rootKey = scopedKey(rootPath, "");
      if (isMultiRoot() && !expanded().has(rootKey) && !filter().trim()) return [];
      return visibleTreeItemsForRoot(rootPath, "");
    });
  }

  function citationItems(target: TreeItem) {
    const selected = treeSelection();
    return uncoveredTreeItems(selected.some((item) => item.path === target.path) ? selected : [target]);
  }

  function citationDisplayForItem(item: TreeItem): string {
    const parsed = parseScopedKey(item.path);
    const display = parsed.rootPath ? displayRelPath(parsed.rootPath, parsed.relPath) : item.path;
    return item.directory ? `${display}/` : display;
  }

  function emitCitations(items: readonly TreeItem[]) {
    const citations = items.map((item) => formatFileCitation(citationDisplayForItem(item)));
    if (props.onCiteSelections) {
      props.onCiteSelections(citations);
      flashHint(zh.emitCitation(citations.join(" ")));
    } else {
      emitCitation(citations.join(" "));
    }
  }

  function Rows(rowProps: { rootPath: string; path: string; depth: number }) {
    const visible = createMemo(() => {
      const entries = children(rowProps.rootPath, rowProps.path);
      return filter().trim() ? entries.filter((entry) => matches(rowProps.rootPath, rowProps.path, entry)) : entries;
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
        <Show when={directoryAt(rowProps.rootPath, rowProps.path)?.error}>
          <div class="remote-tree-note">
            {directoryAt(rowProps.rootPath, rowProps.path)?.error}{" "}
            <button type="button" onClick={() => list(rowProps.rootPath, rowProps.path)}>
              {commonText.retry}
            </button>
          </div>
        </Show>
        <Show when={directoryAt(rowProps.rootPath, rowProps.path)?.loading}>
          <div class="remote-tree-note">{t.loading}</div>
        </Show>
        <Show when={directoryAt(rowProps.rootPath, rowProps.path)?.entries && !visible().length}>
          <div class="remote-tree-note">{filter().trim() ? t.noResults : t.emptyDirectory}</div>
        </Show>
        <For each={rendered()}>
          {(entry) => {
            const path = join(rowProps.path, entry.name);
            const itemKey = scopedKey(rowProps.rootPath, path);
            const isOpen = () =>
              expanded().has(itemKey) ||
              (!!filter().trim() && children(rowProps.rootPath, path).some((child) => matches(rowProps.rootPath, path, child)));
            return (
              <>
                <div
                  ref={(row) => createEffect(() => {
                    if (!props.visible || directoryRevealPath() !== itemKey) return;
                    const frame = requestAnimationFrame(() => {
                      if (row.isConnected && props.visible && directoryRevealPath() === itemKey) {
                        const viewport = tree?.getBoundingClientRect();
                        if (viewport) tree.scrollTop += row.getBoundingClientRect().top - viewport.top - tree.clientHeight / 2;
                      }
                    });
                    onCleanup(() => cancelAnimationFrame(frame));
                  })}
                  class="remote-tree-row"
                  classList={{
                    selected: treeSelection().some((item) => item.path === itemKey) || active()?.key === itemKey,
                    "menu-open": rowMenu()?.key === itemKey,
                    "is-reveal-target": directoryRevealPath() === itemKey,
                  }}
                  data-tree-path={displayRelPath(rowProps.rootPath, path)}
                  style={{ "padding-left": `${8 + rowProps.depth * 14}px` }}
                  draggable={true}
                  onDragStart={(e) => {
                    if (!e.dataTransfer) return;
                    e.dataTransfer.effectAllowed = "copy";
                    const items = citationItems({ path: itemKey, directory: entry.directory });
                    const paths = items.map(citationDisplayForItem);
                    e.dataTransfer.setData(
                      "application/x-antigravity-file",
                      JSON.stringify({
                        host: props.host,
                        project: rowProps.rootPath,
                        paths,
                      }),
                    );
                    e.dataTransfer.setData("text/plain", paths.map(formatFileCitation).join(" "));
                  }}
                  onContextMenu={(e) => openRowMenu(e, rowProps.rootPath, entry, rowProps.path, path)}
                >
                  <button
                    type="button"
                    class="remote-entry"
                    title={displayRelPath(rowProps.rootPath, path)}
                    aria-expanded={entry.directory ? isOpen() : undefined}
                    onKeyDown={(event) => {
                      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                        openRowMenu(event, rowProps.rootPath, entry, rowProps.path, path);
                      }
                    }}
                    onClick={(event) => {
                      const additive = event.ctrlKey || event.metaKey;
                      const range = event.shiftKey;
                      setTreeSelection(selectTreeItems(
                        treeSelection(), range ? visibleTreeItems() : [], { path: itemKey, directory: entry.directory },
                        treeAnchor, range, additive,
                      ));
                      if (!range) treeAnchor = itemKey;
                      const stillCurrent = startOpenIntent();
                      setDirectoryRevealPath(undefined);
                      if (range || additive) return;
                      if (entry.directory) toggle(rowProps.rootPath, path, isOpen());
                      else {
                        setSearchLayout((prev) => onOpenFileInLayout(prev, "tree", paneVisibility().compact));
                        void open(rowProps.rootPath, { path, rootPath: rowProps.rootPath }, stillCurrent);
                      }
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
                      {isOpen() ? <ChevronDown size={ICON_SIZE.xs} /> : <ChevronRight size={ICON_SIZE.xs} />}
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
                        onClick={() => showAction({ kind: "create", rootPath: rowProps.rootPath, path, directory: false })}
                      >
                        <FilePlus size={ICON_SIZE.xs} />
                      </button>
                      <button
                        type="button"
                        class="remote-icon"
                        title={t.newFolder}
                        aria-label={t.newFolder}
                        onClick={() => showAction({ kind: "create", rootPath: rowProps.rootPath, path, directory: true })}
                      >
                        <FolderPlus size={ICON_SIZE.xs} />
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="remote-icon"
                      title={zh.title}
                      aria-label={zh.ariaLabel(entry.name)}
                      onClick={() => emitCitations([{ path: itemKey, directory: entry.directory }])}
                    >
                      <AtSign size={ICON_SIZE.xs} />
                    </button>
                    <button
                      type="button"
                      class="remote-icon"
                      title={commonText.moreActions}
                      aria-label={zh.ariaLabel2(entry.name)}
                      onClick={(e) => openRowMenu(e, rowProps.rootPath, entry, rowProps.path, path)}
                    >
                      <MoreHorizontal size={ICON_SIZE.xs} />
                    </button>
                  </div>
                </div>
                <Show when={entry.directory && isOpen()}>
                  <Rows rootPath={rowProps.rootPath} path={path} depth={rowProps.depth + 1} />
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
    releaseMonacoThemeSync?.();
    releaseMonacoThemeSync = undefined;
    for (const tab of tabs()) {
      tab.listener?.dispose();
      tab.model?.dispose();
      revokeTabBinaryUrl(tab);
    }
  });

  return (
    <div
      ref={workbenchRef}
      class="remote-workbench"
      classList={{
        "is-compact": paneVisibility().compact,
        "sidebar-search": sidebarMode() === "search",
      }}
      style={{ "--explorer-width": `${explorerWidth()}px` }}
      hidden={!props.visible || !props.connected}
    >
      <aside
        class="remote-explorer"
        aria-label={sidebarMode() === "search" ? "工作区搜索" : t.explorer}
        hidden={!paneVisibility().showSidebar}
      >
        <header class="remote-toolbar remote-explorer-toolbar">
          <div class="remote-sidebar-tabs" role="tablist" aria-label="文件面板视图">
            <button
              type="button"
              role="tab"
              class="remote-sidebar-tab"
              classList={{ active: sidebarMode() === "tree" }}
              aria-selected={sidebarMode() === "tree"}
              onClick={() => setSearchLayout((prev) => selectSidebarMode(prev, "tree"))}
            >
              <FolderTree size={ICON_SIZE.xs} />
              <span>文件</span>
            </button>
            <button
              type="button"
              role="tab"
              class="remote-sidebar-tab"
              classList={{ active: sidebarMode() === "search" }}
              aria-selected={sidebarMode() === "search"}
              onClick={() => setSearchLayout((prev) => selectSidebarMode(prev, "search"))}
            >
              <Search size={ICON_SIZE.xs} />
              <span>搜索</span>
            </button>
          </div>
          <div class="remote-explorer-actions">
            <Show when={sidebarMode() === "tree"}>
              <button
                type="button"
                class="remote-icon"
                title={t.newFile}
                aria-label={t.newFile}
                onClick={() => showAction({ kind: "create", rootPath: props.project, path: "", directory: false })}
              >
                <FilePlus size={ICON_SIZE.sm} />
              </button>
              <button
                type="button"
                class="remote-icon"
                title={t.newFolder}
                aria-label={t.newFolder}
                onClick={() => showAction({ kind: "create", rootPath: props.project, path: "", directory: true })}
              >
                <FolderPlus size={ICON_SIZE.sm} />
              </button>
              <button type="button" class="remote-icon" title={t.refresh} aria-label={t.refresh} onClick={refresh}>
                <RefreshCw size={ICON_SIZE.sm} />
              </button>
            </Show>
            <Show when={paneVisibility().compact && active()}>
              <button
                type="button"
                class="remote-icon remote-compact-editor-btn"
                title="查看当前打开的文件"
                aria-label="查看当前打开的文件"
                onClick={() => setSearchLayout((prev) => showCompactEditor(prev))}
              >
                <Code2 size={ICON_SIZE.sm} />
              </button>
            </Show>
          </div>
        </header>
        <div class="remote-explorer-pane" hidden={sidebarMode() !== "tree"}>
          <div class="remote-filter">
          <input
            type="search"
            aria-label={t.filter}
            placeholder={t.filter}
            value={filter()}
            onInput={(e) => setFilter(e.currentTarget.value)}
          />
        </div>
        <div class="remote-tree" ref={tree}>
          <Show
            when={isMultiRoot()}
            fallback={
              <Show when={rootEntries()[0]}>
                {(root) => <Rows rootPath={root().path} path="" depth={0} />}
              </Show>
            }
          >
            <For each={rootEntries()}>
              {(root) => {
                const rootKey = scopedKey(root.path, "");
                const isRootOpen = () => expanded().has(rootKey) || !!filter().trim();
                return (
                  <div class="remote-root-section">
                    <div class="remote-root-header">
                      <button
                        type="button"
                        class="remote-root-toggle"
                        aria-expanded={isRootOpen()}
                        title={root.isPrimary ? `${root.path}（主目录）` : root.path}
                        onClick={() => toggle(root.path, "", isRootOpen())}
                      >
                        {isRootOpen() ? <ChevronDown size={ICON_SIZE.xs} /> : <ChevronRight size={ICON_SIZE.xs} />}
                        <Folder size={ICON_SIZE.xs} class="remote-root-icon" />
                        <span class="remote-root-label">{root.label}</span>
                        <Show when={root.isPrimary}>
                          <Star size={ICON_SIZE.xs} class="remote-root-star" />
                        </Show>
                      </button>
                      <div class="remote-row-actions">
                        <button
                          type="button"
                          class="remote-icon"
                          title={t.newFile}
                          aria-label={t.newFile}
                          onClick={() => showAction({ kind: "create", rootPath: root.path, path: "", directory: false })}
                        >
                          <FilePlus size={12} />
                        </button>
                        <button
                          type="button"
                          class="remote-icon"
                          title={t.newFolder}
                          aria-label={t.newFolder}
                          onClick={() => showAction({ kind: "create", rootPath: root.path, path: "", directory: true })}
                        >
                          <FolderPlus size={12} />
                        </button>
                        <button
                          type="button"
                          class="remote-icon"
                          title={t.refresh}
                          aria-label={t.refresh}
                          onClick={() => void list(root.path, "")}
                        >
                          <RefreshCw size={12} />
                        </button>
                      </div>
                    </div>
                    <Show when={isRootOpen()}>
                      <Rows rootPath={root.path} path="" depth={1} />
                    </Show>
                  </div>
                );
              }}
            </For>
          </Show>
        </div>
        </div>
        <div class="remote-explorer-pane remote-explorer-search-pane" hidden={sidebarMode() !== "search"}>
          <Show when={searchMounted()}>
            <WorkspaceSearchPanel
              host={props.host}
              project={props.project}
              roots={props.roots}
              embedded={true}
              visible={
                props.visible &&
                props.connected &&
                sidebarMode() === "search" &&
                paneVisibility().showSidebar
              }
              connected={props.connected}
              focusNonce={searchLayout().searchFocusNonce}
              onOpenMatch={handleSearchOpenMatch}
            />
          </Show>
        </div>
      </aside>
      <ResizeHandle
        direction="horizontal"
        hidden={!paneVisibility().showResizeHandle}
        onResize={(delta) => updateExplorerWidth(explorerWidth() + delta)}
        onReset={() => updateExplorerWidth(EXPLORER_DEFAULT_WIDTH)}
        ariaLabel={t.explorer}
      />
      <section
        class="remote-editor"
        aria-label={t.editor}
        hidden={!paneVisibility().showEditor}
      >
        <div class="remote-toolbar remote-editor-toolbar">
          <Show when={paneVisibility().showBackToSearch || paneVisibility().showBackToTree}>
            <button
              type="button"
              class="remote-back-btn"
              classList={{ "is-search-back": paneVisibility().showBackToSearch }}
              title={paneVisibility().showBackToSearch ? "返回搜索结果列表" : "返回文件目录树"}
              aria-label={paneVisibility().showBackToSearch ? "返回搜索结果" : "返回文件"}
              onClick={() => setSearchLayout((prev) => returnToCompactSidebar(prev))}
            >
              <ArrowLeft size={ICON_SIZE.xs} />
              <span>{paneVisibility().showBackToSearch ? "返回结果" : "文件"}</span>
            </button>
          </Show>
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
                    title={displayRelPath(tab.rootPath, tab.path)}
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
                    onClick={() => activate(tab, startOpenIntent())}
                  >
                    <FileTypeIcon name={filename(tab.path)} size={14} />
                    <Show when={isMultiRoot()}>
                      <span class="remote-tab-root">{labelForRoot(tab.rootPath)}</span>
                    </Show>
                    <span class="remote-name">{filename(tab.path)}</span>
                  </button>
                  <button
                    type="button"
                    class="remote-icon remote-tab-close"
                    title={dirty().has(tab) ? `${t.unsaved} (${commonText.close})` : commonText.close}
                    aria-label={commonText.close + " " + filename(tab.path)}
                    disabled={busy().has(tab.key) || mutating()}
                    onClick={() => void close(tab)}
                  >
                    <Show when={dirty().has(tab)} fallback={<X size={ICON_SIZE.xs} />}>
                      <span class="remote-dirty" />
                    </Show>
                  </button>
                </div>
              )}
            </For>
          </div>
          <Show when={activePreviewer()?.supportsSplit}>
            <div class="remote-md-toggle" role="group" aria-label={zh.ariaLabel3}>
              <button
                type="button"
                class="remote-md-btn"
                classList={{ active: effectiveViewMode() === "code" }}
                title={zh.title3}
                onClick={() => setActiveViewMode("code")}
              >
                <Code2 size={ICON_SIZE.xs} />
                <span>{zh.span}</span>
              </button>
              <button
                type="button"
                class="remote-md-btn"
                classList={{ active: effectiveViewMode() === "split" }}
                title={zh.title4}
                onClick={() => setActiveViewMode("split")}
              >
                <Columns2 size={ICON_SIZE.xs} />
                <span>{zh.span2}</span>
              </button>
              <button
                type="button"
                class="remote-md-btn"
                classList={{ active: effectiveViewMode() === "preview" }}
                title={zh.title5}
                onClick={() => setActiveViewMode("preview")}
              >
                <BookOpen size={ICON_SIZE.xs} />
                <span>{zh.span3}</span>
              </button>
            </div>
          </Show>
          <Show when={activePreviewer() && !activePreviewer()!.supportsSplit && !activePreviewer()!.binary}>
            <div class="remote-md-toggle" role="group" aria-label="预览与源码切换">
              <button
                type="button"
                class="remote-md-btn"
                classList={{ active: effectiveViewMode() === "preview" }}
                title={zh.title5}
                onClick={() => setActiveViewMode("preview")}
              >
                <Eye size={ICON_SIZE.xs} />
                <span>{zh.span3}</span>
              </button>
              <button
                type="button"
                class="remote-md-btn"
                classList={{ active: effectiveViewMode() === "code" }}
                title={zh.title3}
                onClick={() => setActiveViewMode("code")}
              >
                <Code2 size={ICON_SIZE.xs} />
                <span>{zh.span}</span>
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
                  if (tab) {
                    props.onPreviewHtml?.(isMultiRoot() ? toFullProjectPath(tab.rootPath, tab.path) : tab.path);
                  }
                }}
              >
                <Globe size={ICON_SIZE.xs} />
                <span>预览网页</span>
              </button>
            </div>
          </Show>
          <Show when={!activeIsBinary()}>
            <button
              type="button"
              class="remote-icon remote-save"
              title={t.save}
              aria-label={t.save}
              disabled={!active() || !dirty().has(active()!) || busy().has(active()!.key) || mutating()}
              onClick={save}
            >
              <Save size={ICON_SIZE.sm} />
            </button>
          </Show>
        </div>
        <Show when={active()}>
          {(tab) => (
            <div class="remote-editor-path" title={toFullProjectPath(tab().rootPath, tab().path)}>
              <span class="remote-editor-path-text">{displayRelPath(tab().rootPath, tab().path)}</span>
              <div class="remote-editor-path-actions">
                <Show when={tab().kind === "binary" && tab().binarySizeBytes != null}>
                  <span class="remote-editor-path-badge">{formatByteSize(tab().binarySizeBytes)}</span>
                </Show>
                <Show when={tab().kind === "text" && activePreviewMatch()?.fallbackReason === "exceeds-max-bytes"}>
                  <span class="remote-editor-path-badge">超出预览上限，已切回源码</span>
                </Show>
                <Show when={statusHint()}>
                  <span class="remote-status-hint" role="status">
                    {statusHint()}
                  </span>
                </Show>
                <Show when={busy().has(tab().key)}>
                  <span class="remote-saving">{commonText.saving}</span>
                </Show>
                <button
                  type="button"
                  class="remote-icon"
                  title={zh.title6}
                  aria-label={zh.ariaLabel4}
                  onClick={citeCurrentEditorSelection}
                >
                  <AtSign size={ICON_SIZE.xs} />
                </button>
                <button
                  type="button"
                  class="remote-icon"
                  title={zh.title7}
                  aria-label={zh.title7}
                  onClick={() =>
                    void copyText(displayRelPath(tab().rootPath, tab().path)).then((ok) => {
                      if (ok) flashHint(zh.text);
                    })
                  }
                >
                  <Copy size={ICON_SIZE.xs} />
                </button>
                <button
                  type="button"
                  class="remote-icon"
                  title={commonText.openInExternalEditor}
                  aria-label={commonText.openInExternalEditor}
                  onClick={() =>
                    void openExternal(
                      tab().rootPath,
                      tab().path,
                      tab().kind === "text" && instance?.getModel() === tab().model
                        ? instance?.getPosition()?.lineNumber
                        : undefined,
                    )
                  }
                >
                  <ExternalLink size={ICON_SIZE.xs} />
                </button>
                <button
                  type="button"
                  class="remote-icon"
                  title={commonText.revealInFileManager}
                  aria-label={commonText.revealInFileManager}
                  onClick={() => void revealPath(tab().rootPath, tab().path)}
                >
                  <FolderOpen size={ICON_SIZE.xs} />
                </button>
              </div>
            </div>
          )}
        </Show>
        <Show when={error()}>
          <div class="remote-error" role="alert">
            <span>{error()}</span>
            <button type="button" class="remote-icon" aria-label={commonText.close} onClick={() => setError("")}>
              <X size={ICON_SIZE.sm} />
            </button>
          </div>
        </Show>
        <Show when={!active()}>
          <div class="remote-editor-empty">
            <div class="remote-editor-empty-icon">
              <FileCode size={ICON_SIZE.lg} />
            </div>
            <strong>{busy().size ? t.loadingEditor : t.emptyEditor}</strong>
            <span>{t.textOnly}</span>
          </div>
        </Show>
        <div
          class="remote-editor-stage"
          classList={{
            "md-split": effectiveViewMode() === "split",
            "md-preview-only": effectiveViewMode() === "preview",
          }}
          hidden={!active()}
        >
          <div
            class="remote-monaco"
            hidden={!active() || activeIsBinary() || effectiveViewMode() === "preview"}
            ref={container}
          />
          <Show when={active() && active()!.kind === "binary" && active()!.binaryTooLarge}>
            <div class="remote-preview-too-large">
              <EmptyState
                icon={<FileWarning size={ICON_SIZE.lg} aria-hidden="true" />}
                title="文件体积超出内置预览上限"
                description={`当前文件大小 ${formatByteSize(active()?.binarySizeBytes)}，已超过 ${formatByteSize(BINARY_PREVIEW_MAX_BYTES)} 预览上限，请使用外部应用打开。`}
                actions={
                  <div class="remote-preview-too-large-actions">
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        const tab = active();
                        if (tab) void openExternal(tab.rootPath, tab.path);
                      }}
                    >
                      <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
                      <span>{commonText.openInExternalEditor}</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        const tab = active();
                        if (tab) void revealPath(tab.rootPath, tab.path);
                      }}
                    >
                      <FolderOpen size={ICON_SIZE.sm} aria-hidden="true" />
                      <span>{commonText.revealInFileManager}</span>
                    </Button>
                  </div>
                }
              />
            </div>
          </Show>
          <Show
            when={
              active() &&
              !(active()!.kind === "binary" && active()!.binaryTooLarge) &&
              activePreviewer() &&
              effectiveViewMode() !== "code" &&
              activeFileDescriptor()
            }
          >
            <div class="remote-preview-pane" aria-label={activePreviewer()?.label ?? zh.ariaLabel5}>
              <Dynamic
                component={activePreviewer()!.Component}
                file={activeFileDescriptor()!}
                content={active()?.kind === "text" ? activeContent() : null}
                binaryUrl={active()?.kind === "binary" ? (active()?.binaryUrl ?? null) : null}
                binaryData={active()?.kind === "binary" ? (active()?.binaryData ?? null) : null}
                project={active()?.rootPath ?? props.project}
                host={props.host}
                onOpenExternal={() => {
                  const tab = active();
                  if (tab) void openExternal(tab.rootPath, tab.path);
                }}
                onOpenLightbox={props.onOpenLightbox}
                onOpenFile={(targetPath, line, endLine) => {
                  setSearchLayout((prev) => onOpenFileInLayout(prev, "external", paneVisibility().compact));
                  openLocation({
                    path: targetPath,
                    rootPath: active()?.rootPath,
                    startLine: line,
                    endLine,
                  });
                }}
                mermaidLabels={props.mermaidLabels}
                onRefresh={() => {
                  const tab = active();
                  if (tab) void reloadTab(tab);
                }}
              />
            </div>
          </Show>
        </div>
      </section>

      <ContextMenu open={Boolean(rowMenu())} anchor={rowMenu()} items={rowMenuItems()}
        onClose={() => setRowMenu(null)} minWidth={216} ariaLabel={commonText.moreActions} />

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
                        (tab) =>
                          tab.rootPath === entry.rootPath &&
                          dirty().has(tab) &&
                          inEntry(tab.path, join(entry.path, entry.name)),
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
