import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Columns2,
  ExternalLink,
  GitCompareArrows,
  RefreshCw,
  Rows2,
  Undo2,
  X,
} from "lucide-solid";
import type { editor } from "monaco-editor";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { t } from "../i18n";
import { BINARY_DIFF_PLACEHOLDER, diffQuestion, isBinaryDiff, type DiffLineChange } from "../lib/diffQuestion";
import { buildMonacoEditorOptions, type CodeFontSettings } from "../lib/editorTerminalSettings";
import { buildWorkspaceRootEntries, formatWorkspaceDisplayPath, resolveWorkspaceTargetPath } from "../lib/workspaces";
import { ensureMonacoThemes, type MonacoApi } from "../project-files";
import { resolvedTheme } from "../theme";
import { askConfirm } from "./ConfirmDialog";
import { FileTypeIcon } from "./FileTypeIcon";
import "./DiffReview.css";
import { commonText, diffReviewText as zh } from "../locales/zh-CN";

export type FileDiffItem = {
  uri: string;
  path: string;
  originalContent: string;
  modifiedContent: string;
  additions: number;
  deletions: number;
};

export type DiffReviewProps = {
  host: string;
  project: string;
  roots?: readonly string[];
  items: readonly FileDiffItem[];
  onItems: (items: FileDiffItem[]) => void;
  onClose: () => void;
  embedded?: boolean;
  selectedPath?: string;
  onOpenInEditor?: (path: string) => void;
  onAskAboutChange?: (text: string) => void;
  onKeepFile?: (uri: string) => void;
  codeFont?: Partial<CodeFontSettings>;
};

type DiffLine = { kind: "context" | "added" | "removed"; text: string };
type NumberedDiffLine = DiffLine & { oldLine?: number; newLine?: number };
type DiffViewMode = "split" | "inline";

function canUndo(item: FileDiffItem) {
  return /^file:\/\//i.test(item.uri);
}

type DiffTreeFolder = {
  kind: "folder";
  name: string;
  key: string;
  children: DiffTreeNode[];
};

type DiffTreeFile = {
  kind: "file";
  name: string;
  relativePath: string;
  item: FileDiffItem;
};

type DiffTreeNode = DiffTreeFolder | DiffTreeFile;

const editorModule = () => import("../monaco");
let diffModelSeq = 0;

function splitLines(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function matchLines(old: string[], next: string[]): DiffLine[] {
  const trace: Int32Array[] = [];
  for (let distance = 0; distance <= Math.min(old.length + next.length, 384); distance++) {
    const previous = trace[distance - 1];
    const frontier = new Int32Array(distance + 1);
    for (let i = 0; i <= distance; i++) {
      const diagonal = 2 * i - distance;
      let x =
        distance === 0
          ? 0
          : i === 0 || (i < distance && previous[i - 1] < previous[i])
            ? previous[i]
            : previous[i - 1] + 1;
      let y = x - diagonal;
      while (x < old.length && y < next.length && old[x] === next[y]) {
        x++;
        y++;
      }
      frontier[i] = x;
      if (x < old.length || y < next.length) continue;

      const lines: DiffLine[] = [];
      for (let d = distance; d > 0; d--) {
        const i = (x - y + d) / 2;
        const row = trace[d - 1];
        const inserted = i === 0 || (i < d && row[i - 1] < row[i]);
        const previousX = row[inserted ? i : i - 1];
        const previousY = previousX - (x - y + (inserted ? 1 : -1));
        while (x > previousX && y > previousY) {
          lines.push({ kind: "context", text: old[--x] });
          y--;
        }
        lines.push(inserted ? { kind: "added", text: next[--y] } : { kind: "removed", text: old[--x] });
      }
      while (x > 0) lines.push({ kind: "context", text: old[--x] });
      return lines.reverse();
    }
    trace.push(frontier);
  }

  return [
    ...old.map((text): DiffLine => ({ kind: "removed", text })),
    ...next.map((text): DiffLine => ({ kind: "added", text })),
  ];
}

export function unifiedLines(original: string, modified: string): DiffLine[] {
  const old = splitLines(original);
  const next = splitLines(modified);
  let prefix = 0;
  while (prefix < Math.min(old.length, next.length) && old[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < Math.min(old.length, next.length) - prefix &&
    old[old.length - suffix - 1] === next[next.length - suffix - 1]
  )
    suffix++;
  const middle = matchLines(old.slice(prefix, old.length - suffix), next.slice(prefix, next.length - suffix));
  const context = (text: string): DiffLine => ({ kind: "context", text });
  return [...old.slice(0, prefix).map(context), ...middle, ...old.slice(old.length - suffix).map(context)];
}

function unifiedChanges(original: string, modified: string): DiffLineChange[] {
  const changes: DiffLineChange[] = [];
  let oldLine = 1;
  let newLine = 1;
  let start: [number, number] | undefined;
  for (const { kind } of [...unifiedLines(original, modified), { kind: "context" }]) {
    if (kind === "context") {
      if (start) {
        changes.push({
          originalStartLineNumber: oldLine === start[0] ? oldLine - 1 : start[0],
          originalEndLineNumber: oldLine === start[0] ? 0 : oldLine - 1,
          modifiedStartLineNumber: newLine === start[1] ? newLine - 1 : start[1],
          modifiedEndLineNumber: newLine === start[1] ? 0 : newLine - 1,
        });
        start = undefined;
      }
      oldLine++;
      newLine++;
    } else {
      start ??= [oldLine, newLine];
      if (kind === "removed") oldLine++;
      else newLine++;
    }
  }
  return changes;
}

function displayPath(path: string, project: string, roots?: readonly string[]): string {
  const effectiveRoots = roots && roots.length > 0 ? roots : project ? [project] : [];
  if (effectiveRoots.length > 1) {
    return formatWorkspaceDisplayPath(effectiveRoots, path);
  }
  const normPath = path.replace(/\\/g, "/");
  const normProject = project.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normProject) return normPath;
  const winStyle = /^[a-zA-Z]:\//.test(normProject) || /^[a-zA-Z]:\//.test(normPath);
  const cmpPath = winStyle ? normPath.toLowerCase() : normPath;
  const cmpPrefix = (winStyle ? normProject.toLowerCase() : normProject) + "/";
  return cmpPath.startsWith(cmpPrefix) ? normPath.slice(normProject.length + 1) : normPath;
}

function buildDiffTree(items: readonly FileDiffItem[], project: string, roots?: readonly string[]): DiffTreeNode[] {
  type MutableFolder = {
    name: string;
    key: string;
    folders: Map<string, MutableFolder>;
    files: DiffTreeFile[];
  };

  const root: MutableFolder = { name: "", key: "", folders: new Map(), files: [] };

  for (const item of items) {
    const rel = displayPath(item.path, project, roots).replace(/^\/+/, "");
    const parts = rel.split("/").filter(Boolean);
    const name = parts.at(-1) ?? rel;
    let cursor = root;
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let folder = cursor.folders.get(seg);
      if (!folder) {
        folder = { name: seg, key: prefix, folders: new Map(), files: [] };
        cursor.folders.set(seg, folder);
      }
      cursor = folder;
    }
    cursor.files.push({ kind: "file", name, relativePath: rel, item });
  }

  function compact(folder: MutableFolder): DiffTreeNode[] {
    const folderNodes: DiffTreeFolder[] = [...folder.folders.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((child) => {
        let current = child;
        let combinedName = child.name;
        while (current.files.length === 0 && current.folders.size === 1) {
          const only = [...current.folders.values()][0];
          combinedName = `${combinedName}/${only.name}`;
          current = only;
        }
        return {
          kind: "folder",
          name: combinedName,
          key: current.key,
          children: compact(current),
        };
      });

    const fileNodes = [...folder.files].sort((a, b) => a.name.localeCompare(b.name));
    return [...folderNodes, ...fileNodes];
  }

  return compact(root);
}

function toDiffModelPath(path: string, seq: number): string {
  const clean = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const safe = clean || "untitled.txt";
  return `/diff-${seq}/${safe}`;
}

export function DiffStats(props: { additions: number; deletions: number }) {
  return (
    <span class="diff-stats">
      <span class="diff-additions" aria-label={t.diff.additions(props.additions)}>
        +{props.additions}
      </span>
      <span class="diff-stats-sep" aria-hidden="true">
        /
      </span>
      <span class="diff-deletions" aria-label={t.diff.deletions(props.deletions)}>
        -{props.deletions}
      </span>
    </span>
  );
}

export function DiffReview(props: DiffReviewProps) {
  const [selected, select] = createSignal("");
  const [busy, setBusy] = createSignal<"refresh" | "action">();
  const [error, setError] = createSignal("");
  const [applied, setApplied] = createSignal(false);
  const [viewMode, setViewMode] = createSignal<DiffViewMode>("split");
  const [reviewed, setReviewed] = createSignal<Set<string>>(new Set());
  const [collapsedDirs, setCollapsedDirs] = createSignal<Set<string>>(new Set());
  const [monacoReady, setMonacoReady] = createSignal(false);
  const [monacoFailed, setMonacoFailed] = createSignal(false);
  const [hunks, setHunks] = createSignal<readonly DiffLineChange[]>([]);
  const [rootFilter, setRootFilter] = createSignal<string>("all");

  const effectiveRoots = createMemo(() =>
    props.roots && props.roots.length > 0 ? [...props.roots] : props.project ? [props.project] : [],
  );
  const rootEntries = createMemo(() => buildWorkspaceRootEntries(effectiveRoots()));
  const isMultiRoot = () => rootEntries().length > 1;
  createEffect(() => {
    const cur = rootFilter();
    if (cur !== "all" && !rootEntries().some((e) => e.path === cur)) {
      setRootFilter("all");
    }
  });
  const filteredItems = createMemo(() => {
    const filter = rootFilter();
    if (filter === "all" || !isMultiRoot()) return props.items;
    const roots = effectiveRoots();
    return props.items.filter((item) => {
      const resolved = resolveWorkspaceTargetPath(roots, item.path);
      return resolved?.rootPath === filter;
    });
  });

  const [monacoHost, setMonacoHost] = createSignal<HTMLDivElement>();
  let diffEditor: editor.IStandaloneDiffEditor | undefined;
  let diffListener: { dispose: () => void } | undefined;
  let loadedMonaco: MonacoApi | undefined;
  let currentOrigModel: editor.ITextModel | undefined;
  let currentModModel: editor.ITextModel | undefined;
  let initPromise: Promise<void> | undefined;
  let alive = true;

  // Sync optional external selectedPath hint
  createEffect(() => {
    const wanted = props.selectedPath;
    if (!wanted) return;
    const roots = effectiveRoots();
    const match = props.items.find(
      (item) => item.path === wanted || displayPath(item.path, props.project, roots) === wanted,
    );
    if (match) {
      setRootFilter("all");
      select(match.uri);
    }
  });

  // Drop stale reviewed entries when items change
  createEffect(() => {
    const uris = new Set(props.items.map((item) => item.uri));
    setReviewed((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const uri of prev) {
        if (uris.has(uri)) next.add(uri);
        else changed = true;
      }
      return changed ? next : prev;
    });
  });

  const current = createMemo(() => filteredItems().find((file) => file.uri === selected()) ?? filteredItems()[0]);
  const binaryDiff = createMemo(() => {
    const file = current();
    return !!file && isBinaryDiff(file.originalContent, file.modifiedContent);
  });
  const questions = createMemo(() => {
    const file = current();
    if (!file || binaryDiff()) return [];
    const changes = monacoFailed() ? unifiedChanges(file.originalContent, file.modifiedContent) : hunks();
    return changes.flatMap((hunk) => {
      const text = diffQuestion(displayPath(file.path, props.project, effectiveRoots()), file.originalContent, file.modifiedContent, hunk);
      return text ? [{ line: Math.max(1, hunk.modifiedStartLineNumber), text }] : [];
    });
  });
  const undoableItems = createMemo(() => filteredItems().filter(canUndo));
  const treeNodes = createMemo(() => buildDiffTree(filteredItems(), props.project, effectiveRoots()));
  const reviewedCount = createMemo(() => {
    const set = reviewed();
    return props.items.filter((item) => set.has(item.uri)).length;
  });

  const totals = createMemo(() =>
    props.items.reduce(
      (acc, item) => ({
        additions: acc.additions + item.additions,
        deletions: acc.deletions + item.deletions,
      }),
      { additions: 0, deletions: 0 },
    ),
  );

  // Fallback unified lines (only computed when Monaco failed)
  const lines = createMemo<NumberedDiffLine[]>(() => {
    if (!monacoFailed()) return [];
    const file = current();
    if (!file) return [];
    let oldNum = 1;
    let newNum = 1;
    return unifiedLines(file.originalContent, file.modifiedContent).map((line) => {
      if (line.kind === "removed") {
        return { ...line, oldLine: oldNum++ };
      }
      if (line.kind === "added") {
        return { ...line, newLine: newNum++ };
      }
      return { ...line, oldLine: oldNum++, newLine: newNum++ };
    });
  });

  const monacoTypography = createMemo(() => buildMonacoEditorOptions(props.codeFont));

  async function ensureDiffEditor() {
    const host = monacoHost();
    if (diffEditor || monacoFailed() || !host) return;
    if (initPromise) {
      await initPromise;
      return;
    }
    initPromise = (async () => {
      try {
        const { monaco } = await editorModule();
        if (!alive) return;
        ensureMonacoThemes(monaco);
        loadedMonaco = monaco;
        const themeName = untrack(resolvedTheme) === "dark" ? "ag-dark" : "ag-light";
        const typography = untrack(monacoTypography);
        diffEditor = monaco.editor.createDiffEditor(host, {
          theme: themeName,
          readOnly: true,
          originalEditable: false,
          automaticLayout: true,
          renderSideBySide: untrack(viewMode) === "split",
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          fontFamily: typography.fontFamily,
          fontSize: typography.fontSize,
          lineHeight: typography.lineHeight,
          fontLigatures: typography.fontLigatures,
          renderIndicators: true,
          renderMarginRevertIcon: false,
          ignoreTrimWhitespace: false,
          diffCodeLens: false,
          enableSplitViewResizing: true,
          useInlineViewWhenSpaceIsLimited: false,
        });
        diffListener = diffEditor.onDidUpdateDiff(() => setHunks(diffEditor?.getLineChanges() ?? []));
        setMonacoReady(true);
      } catch {
        if (alive) setMonacoFailed(true);
      }
    })();
    await initPromise;
  }

  // Sync theme on Monaco DiffEditor
  createEffect(() => {
    const themeName = resolvedTheme() === "dark" ? "ag-dark" : "ag-light";
    if (monacoReady() && loadedMonaco) {
      loadedMonaco.editor.setTheme(themeName);
    }
  });

  // Sync live code typography settings on Monaco DiffEditor
  createEffect(() => {
    const typography = monacoTypography();
    if (!monacoReady() || !diffEditor || !loadedMonaco) return;
    diffEditor.updateOptions(typography);
    try {
      loadedMonaco.editor.remeasureFonts();
    } catch {
      // Ignore font measurement errors in headless environments
    }
    const rafId = requestAnimationFrame(() => {
      if (alive) diffEditor?.layout();
    });
    onCleanup(() => cancelAnimationFrame(rafId));
  });

  // Sync Side-by-Side vs Inline option
  createEffect(() => {
    const sideBySide = viewMode() === "split";
    if (monacoReady() && diffEditor) {
      diffEditor.updateOptions({ renderSideBySide: sideBySide });
      requestAnimationFrame(() => diffEditor?.layout());
    }
  });

  // Bind current file diff models to Monaco DiffEditor
  createEffect(() => {
    const file = current();
    const failed = monacoFailed();
    setHunks([]);
    if (failed) return;

    if (!file) {
      if (diffEditor) {
        diffEditor.setModel(null);
      }
      currentOrigModel?.dispose();
      currentModModel?.dispose();
      currentOrigModel = undefined;
      currentModModel = undefined;
      return;
    }

    const ready = monacoReady();
    if (!ready) {
      void ensureDiffEditor();
      return;
    }

    if (!diffEditor || !loadedMonaco) return;
    try {
      const seq = ++diffModelSeq;
      const rel = displayPath(file.path, props.project, effectiveRoots());
      const origUri = loadedMonaco.Uri.from({
        scheme: "ag-diff-orig",
        path: toDiffModelPath(rel, seq),
      });
      const modUri = loadedMonaco.Uri.from({
        scheme: "ag-diff-mod",
        path: toDiffModelPath(rel, seq),
      });

      const nextOrig = loadedMonaco.editor.createModel(file.originalContent, undefined, origUri);
      const nextMod = loadedMonaco.editor.createModel(file.modifiedContent, undefined, modUri);
      const prevOrig = currentOrigModel;
      const prevMod = currentModModel;

      diffEditor.setModel({ original: nextOrig, modified: nextMod });
      currentOrigModel = nextOrig;
      currentModModel = nextMod;

      prevOrig?.dispose();
      prevMod?.dispose();

      requestAnimationFrame(() => diffEditor?.layout());
    } catch {
      setMonacoFailed(true);
    }
  });

  onCleanup(() => {
    alive = false;
    diffListener?.dispose();
    diffListener = undefined;
    try {
      diffEditor?.setModel(null);
      diffEditor?.dispose();
    } catch {
      // Ignore cleanup errors
    }
    diffEditor = undefined;
    currentOrigModel?.dispose();
    currentModModel?.dispose();
    currentOrigModel = undefined;
    currentModModel = undefined;
  });

  async function refreshItems() {
    try {
      const roots = effectiveRoots();
      props.onItems(
        await invoke<FileDiffItem[]>("get_diffs", {
          host: props.host,
          project: props.project,
          roots: roots.length > 1 ? roots : null,
        }),
      );
    } catch (err) {
      setError(`${t.diff.refreshError}：${String(err)}`);
    }
  }

  async function refresh() {
    if (busy()) return;
    setBusy("refresh");
    setError("");
    setApplied(false);
    try {
      await refreshItems();
    } finally {
      setBusy(undefined);
    }
  }

  function toggleKeep(uri: string, advance = false) {
    const already = reviewed().has(uri);
    setReviewed((prev) => {
      const next = new Set(prev);
      if (already) next.delete(uri);
      else next.add(uri);
      return next;
    });
    if (!already) {
      props.onKeepFile?.(uri);
      if (advance) {
        const nextUnreviewed = props.items.find((item) => item.uri !== uri && !reviewed().has(item.uri));
        if (nextUnreviewed) select(nextUnreviewed.uri);
      }
    }
  }

  function keepAll() {
    const next = new Set(props.items.map((item) => item.uri));
    setReviewed(next);
    for (const item of props.items) {
      props.onKeepFile?.(item.uri);
    }
  }

  async function discard(items: readonly FileDiffItem[]) {
    if (busy() || !items.length || !items.every(canUndo)) return;
    const { host, project } = props;
    const diffs = items.map(({ uri, originalContent, modifiedContent }) => ({
      uri, originalContent, modifiedContent,
    }));
    const confirmed = await askConfirm({
      title: t.diff.discard,
      message: t.diff.confirmDiscard(diffs.length),
      confirmLabel: t.diff.discard,
      tone: "danger",
    });
    if (!confirmed || !alive || busy() || host !== props.host || project !== props.project) return;
    setBusy("action");
    setError("");
    setApplied(false);
    try {
      const roots = effectiveRoots();
      await invoke("discard_diff", {
        host,
        project,
        diffs,
        roots: roots.length > 1 ? roots : null,
      });
      setApplied(true);
      await refreshItems();
    } catch (err) {
      setError(`${t.diff.actionError}：${String(err)}`);
    } finally {
      setBusy(undefined);
    }
  }

  function toggleFolder(key: string) {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function TreeRows(treeProps: { nodes: DiffTreeNode[]; depth: number }) {
    return (
      <For each={treeProps.nodes}>
        {(node) => {
          if (node.kind === "folder") {
            const isOpen = () => !collapsedDirs().has(node.key);
            return (
              <>
                <button
                  type="button"
                  class="diff-tree-folder"
                  style={{ "padding-left": `${10 + treeProps.depth * 14}px` }}
                  aria-expanded={isOpen()}
                  onClick={() => toggleFolder(node.key)}
                >
                  {isOpen() ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <FileTypeIcon name={node.name} directory open={isOpen()} size={14} />
                  <span class="diff-tree-folder-name">{node.name}</span>
                </button>
                <Show when={isOpen()}>
                  <TreeRows nodes={node.children} depth={treeProps.depth + 1} />
                </Show>
              </>
            );
          }

          const item = node.item;
          const isSelected = () => current()?.uri === item.uri;
          const isReviewed = () => reviewed().has(item.uri);
          return (
            <div
              class="diff-tree-file-row"
              classList={{ selected: isSelected(), reviewed: isReviewed() }}
              style={{ "padding-left": `${10 + treeProps.depth * 14}px` }}
            >
              <button
                class="diff-file diff-tree-file-btn"
                type="button"
                aria-pressed={isSelected()}
                title={item.path}
                onClick={() => select(item.uri)}
              >
                <FileTypeIcon name={node.name} size={14} />
                <span class="diff-file-path">{node.name}</span>
                <Show when={isReviewed()}>
                  <span class="diff-reviewed-pill" title={zh.title}>
                    <Check size={11} />
                  </span>
                </Show>
                <DiffStats additions={item.additions} deletions={item.deletions} />
              </button>
              <div class="diff-row-quick-actions">
                <button
                  type="button"
                  class="diff-mini-btn keep"
                  classList={{ active: isReviewed() }}
                  title={isReviewed() ? zh.diffMiniBtn : zh.diffMiniBtn2}
                  aria-label={isReviewed() ? zh.diffMiniBtn : zh.diffMiniBtn2}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleKeep(item.uri, !isReviewed());
                  }}
                >
                  <Check size={12} />
                </button>
                <Show when={canUndo(item)}>
                  <button
                    type="button"
                    class="diff-mini-btn undo"
                    title={zh.title2}
                    aria-label={zh.ariaLabel(node.name)}
                    disabled={!!busy()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void discard([item]);
                    }}
                  >
                    <Undo2 size={12} />
                  </button>
                </Show>
              </div>
            </div>
          );
        }}
      </For>
    );
  }

  return (
    <aside
      class="diff-panel"
      classList={{ embedded: !!props.embedded }}
      aria-label={t.diff.title}
      aria-busy={!!busy()}
    >
      <Show
        when={!props.embedded}
        fallback={
          <div class="diff-toolbar">
            <div class="diff-toolbar-meta">
              <span class="diff-count-badge">{t.diff.fileCount(props.items.length)}</span>
              <Show when={props.items.length > 0}>
                <DiffStats additions={totals().additions} deletions={totals().deletions} />
                <Show when={reviewedCount() > 0}>
                  <span class="diff-reviewed-progress">
                    {zh.diffReviewedProgress}{reviewedCount()}/{props.items.length}
                  </span>
                </Show>
              </Show>
            </div>
            <div class="diff-toolbar-right">
              <Show when={props.items.length > 0 && !monacoFailed()}>
                <div class="diff-view-toggle" role="group" aria-label={zh.ariaLabel2}>
                  <button
                    type="button"
                    class="diff-view-btn"
                    classList={{ active: viewMode() === "split" }}
                    title={zh.title3}
                    onClick={() => setViewMode("split")}
                  >
                    <Columns2 size={13} />
                    <span>{zh.span}</span>
                  </button>
                  <button
                    type="button"
                    class="diff-view-btn"
                    classList={{ active: viewMode() === "inline" }}
                    title={zh.title4}
                    onClick={() => setViewMode("inline")}
                  >
                    <Rows2 size={13} />
                    <span>{zh.span2}</span>
                  </button>
                </div>
              </Show>
              <button
                type="button"
                class="icon"
                title={t.diff.refresh}
                aria-label={t.diff.refresh}
                disabled={!!busy()}
                onClick={() => void refresh()}
              >
                <RefreshCw size={14} classList={{ spin: busy() === "refresh" }} />
              </button>
            </div>
          </div>
        }
      >
        <header class="diff-header">
          <div>
            <GitCompareArrows size={17} />
            <h2>{t.diff.title}</h2>
          </div>
          <div>
            <Show when={props.items.length > 0 && !monacoFailed()}>
              <div class="diff-view-toggle" role="group" aria-label={zh.ariaLabel2}>
                <button
                  type="button"
                  class="diff-view-btn"
                  classList={{ active: viewMode() === "split" }}
                  title={zh.title5}
                  onClick={() => setViewMode("split")}
                >
                  <Columns2 size={13} />
                  <span>{zh.span}</span>
                </button>
                <button
                  type="button"
                  class="diff-view-btn"
                  classList={{ active: viewMode() === "inline" }}
                  title={zh.title6}
                  onClick={() => setViewMode("inline")}
                >
                  <Rows2 size={13} />
                  <span>{zh.span2}</span>
                </button>
              </div>
            </Show>
            <button
              type="button"
              class="icon"
              title={t.diff.refresh}
              aria-label={t.diff.refresh}
              disabled={!!busy()}
              onClick={() => void refresh()}
            >
              <RefreshCw size={15} classList={{ spin: busy() === "refresh" }} />
            </button>
            <button type="button" class="icon" title={t.diff.close} aria-label={t.diff.close} onClick={props.onClose}>
              <X size={17} />
            </button>
          </div>
        </header>
      </Show>

      <Show when={isMultiRoot() && props.items.length > 0}>
        <div class="diff-root-filter" role="group" aria-label="按工作区目录筛选变更">
          <button
            type="button"
            class="diff-root-chip"
            classList={{ active: rootFilter() === "all" }}
            onClick={() => setRootFilter("all")}
          >
            全部 ({props.items.length})
          </button>
          <For each={rootEntries()}>
            {(entry) => {
              const count = () =>
                props.items.filter(
                  (item) => resolveWorkspaceTargetPath(effectiveRoots(), item.path)?.rootPath === entry.path,
                ).length;
              return (
                <button
                  type="button"
                  class="diff-root-chip"
                  classList={{ active: rootFilter() === entry.path }}
                  title={entry.path}
                  onClick={() => setRootFilter(entry.path)}
                >
                  {entry.label} ({count()})
                </button>
              );
            }}
          </For>
        </div>
      </Show>

      <div class="diff-status" role="status">
        {busy() === "refresh" ? t.diff.refreshing : busy() === "action" ? t.diff.applying : applied() ? t.diff.applied : ""}
      </div>
      <Show when={error()}>
        <div class="diff-error notice" role="alert">
          {error()}
        </div>
      </Show>

      <Show
        when={current()}
        fallback={
          <div class="diff-empty-state">
            <div class="diff-empty-icon">
              <GitCompareArrows size={20} />
            </div>
            <p class="diff-empty">{t.diff.empty}</p>
          </div>
        }
      >
        {(file) => (
          <>
            <div class="diff-file-list diff-tree-list" role="group" aria-label={t.diff.files}>
              <TreeRows nodes={treeNodes()} depth={0} />
            </div>

            <div class="diff-actions diff-batch-bar" role="group" aria-label={t.diff.batchActions}>
              <strong>
                {t.diff.batchActions} ({reviewedCount()}/{props.items.length}{zh.strong}
              </strong>
              <Show when={undoableItems().length > 0}>
                <button
                  type="button"
                  class="diff-discard-all"
                  disabled={!!busy()}
                  onClick={() => void discard(undoableItems())}
                >
                  <Undo2 size={12} />
                  <span>{zh.span4}</span>
                </button>
              </Show>
              <button
                type="button"
                class="secondary diff-keep-btn"
                disabled={!!busy() || reviewedCount() === props.items.length}
                onClick={keepAll}
              >
                <CheckCheck size={13} />
                <span>{zh.span3}</span>
              </button>
            </div>

            <div class="diff-preview-title" title={file().path}>
              <div class="diff-preview-file-meta">
                <FileTypeIcon name={displayPath(file().path, props.project, effectiveRoots())} size={14} />
                <strong>{displayPath(file().path, props.project, effectiveRoots())}</strong>
                <DiffStats additions={file().additions} deletions={file().deletions} />
              </div>
              <div class="diff-preview-file-actions">
                <Show when={props.onOpenInEditor}>
                  <button
                    type="button"
                    class="icon diff-open-btn"
                    title={zh.title7}
                    aria-label={zh.title7}
                    onClick={() => props.onOpenInEditor?.(file().path)}
                  >
                    <ExternalLink size={13} />
                  </button>
                </Show>
                <button
                  type="button"
                  class="secondary compact diff-keep-btn"
                  classList={{ active: reviewed().has(file().uri) }}
                  disabled={!!busy()}
                  onClick={() => toggleKeep(file().uri, !reviewed().has(file().uri))}
                >
                  <Check size={13} />
                  <span>{reviewed().has(file().uri) ? zh.span5 : zh.span6}</span>
                </button>
                <Show when={canUndo(file())}>
                  <button
                    type="button"
                    class="secondary compact diff-discard"
                    disabled={!!busy()}
                    onClick={() => void discard([file()])}
                  >
                    <Undo2 size={13} />
                    <span>{commonText.undo}</span>
                  </button>
                </Show>
              </div>
            </div>
            <Show when={props.onAskAboutChange}>
              <details class="diff-questions">
                <summary>{zh.askAboutChange}</summary>
                <Show
                  when={questions().length > 0}
                  fallback={<p>{binaryDiff() ? BINARY_DIFF_PLACEHOLDER : zh.askAboutChangeUnavailable}</p>}
                >
                  <For each={questions()}>
                    {(question) => (
                      <button type="button" class="secondary compact" onClick={() => props.onAskAboutChange?.(question.text)}>
                        {zh.askAboutChangeAt(question.line)}
                      </button>
                    )}
                  </For>
                </Show>
              </details>
            </Show>
          </>
        )}
      </Show>

      <div
        class="diff-monaco-host"
        hidden={!current() || monacoFailed()}
      >
        <div class="diff-monaco-editor" ref={setMonacoHost} />
        <Show when={current() && !monacoReady() && !monacoFailed()}>
          <div class="diff-monaco-loading">{zh.diffMonacoLoading}</div>
        </Show>
      </div>

      <Show when={current() && monacoFailed()}>
        <div class="diff-lines" tabIndex={0} aria-label={t.diff.unified}>
          <Show
            when={lines().some((line) => line.kind !== "context")}
            fallback={
              <div class="diff-empty-state compact">
                <p class="diff-empty">{t.diff.noLines}</p>
              </div>
            }
          >
            <For each={lines()}>
              {(line) => (
                <div class={`diff-line diff-line-numbered diff-line-${line.kind}`}>
                  <span class="diff-line-num" aria-hidden="true">
                    {line.oldLine ?? ""}
                  </span>
                  <span class="diff-line-num" aria-hidden="true">
                    {line.newLine ?? ""}
                  </span>
                  <span class="diff-line-sign" aria-hidden="true">
                    {line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}
                  </span>
                  <code>{line.text.replace(/\r?\n$/, "")}</code>
                </div>
              )}
            </For>
          </Show>
        </div>
      </Show>

    </aside>
  );
}
