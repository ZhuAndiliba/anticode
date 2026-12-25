import { invoke } from "../lib/backend";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  RefreshCw,
  Replace,
  ReplaceAll,
  Search,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { askConfirm } from "./ConfirmDialog";
import { FileTypeIcon } from "./FileTypeIcon";
import { ICON_SIZE } from "./ui";
import "./WorkspaceSearchPanel.css";
import { commonText, workspaceSearchPanelText as zh } from "../locales/zh-CN";
import { isCompositionKey } from "../lib/composerKeyboard";
import { escapeRegExp, splitFilePath } from "../lib/paths";
import { buildWorkspaceRootEntries } from "../lib/workspaces";
import { canSearchWorkspace, createWorkspaceSearchRequests, workspaceMultiRootReplaceSnapshots, workspaceReplaceSnapshot, workspaceSearchLiteral } from "../lib/workspaceSearch";

export type WorkspaceSearchMatch = {
  path: string;
  line: number;
  column: number;
  preview: string;
  rootPath?: string;
  rootLabel?: string;
};

export type ReplaceResult = {
  filesChanged: number;
  replacements: number;
};

export type WorkspaceSearchPanelProps = {
  host: string;
  project: string;
  roots?: readonly string[];
  visible?: boolean;
  connected?: boolean;
  initialQuery?: string;
  maxResults?: number;
  embedded?: boolean;
  focusNonce?: number;
  onOpenMatch: (path: string, line: number, column: number, literal?: string, rootPath?: string) => void;
  onClose?: () => void;
};

type FileMatchGroup = {
  key: string;
  path: string;
  rootPath?: string;
  rootLabel?: string;
  name: string;
  dir: string;
  matches: WorkspaceSearchMatch[];
};

const DEFAULT_MAX_RESULTS = 500;

function renderMatchPreview(
  preview: string,
  query: string,
  caseSensitive: boolean,
  isRegex: boolean,
): JSX.Element {
  const trimmed = preview.replace(/\r?\n$/, "");
  const q = query;
  if (!q) return <span>{trimmed}</span>;

  let regex: RegExp | null = null;
  try {
    const pattern = isRegex ? q : escapeRegExp(q);
    regex = new RegExp(pattern, caseSensitive ? "g" : "gi");
  } catch {
    return <span>{trimmed}</span>;
  }

  const parts: JSX.Element[] = [];
  let lastIndex = 0;
  let guard = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null && guard < 40) {
    guard++;
    const text = match[0];
    if (!text) {
      regex.lastIndex++;
      continue;
    }
    if (match.index > lastIndex) {
      parts.push(<span>{trimmed.slice(lastIndex, match.index)}</span>);
    }
    parts.push(<mark class="ws-match-hl">{text}</mark>);
    lastIndex = match.index + text.length;
  }

  if (lastIndex < trimmed.length) {
    parts.push(<span>{trimmed.slice(lastIndex)}</span>);
  }
  return <>{parts.length ? parts : trimmed}</>;
}

export function WorkspaceSearchPanel(props: WorkspaceSearchPanelProps): JSX.Element {
  const [query, setQuery] = createSignal(props.initialQuery ?? "");
  const [replacement, setReplacement] = createSignal("");
  const [showReplace, setShowReplace] = createSignal(false);
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [isRegex, setIsRegex] = createSignal(false);
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
  const [selected, setSelected] = createSignal<WorkspaceSearchMatch>();
  const [searching, setSearching] = createSignal(false);
  const [replacing, setReplacing] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [rootFilter, setRootFilter] = createSignal<string>("all");

  let searchInputRef: HTMLInputElement | undefined;
  let resultsRef: HTMLDivElement | undefined;
  let scrollTop = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let confirming = false;
  let alive = true;

  const isVisible = () => props.visible !== false;
  const isConnected = () => props.connected !== false;
  const isEmbedded = () => Boolean(props.embedded);
  const rootEntries = createMemo(() =>
    buildWorkspaceRootEntries(props.roots && props.roots.length > 0 ? props.roots : props.project ? [props.project] : []),
  );
  const isMultiRoot = () => rootEntries().length > 1;
  createEffect(() => {
    const entries = rootEntries();
    const current = rootFilter();
    if (current !== "all" && !entries.some((e) => e.path === current)) {
      setRootFilter("all");
    }
  });
  const activeSearchRoots = createMemo(() => {
    const entries = rootEntries();
    const filter = rootFilter();
    if (filter !== "all" && entries.some((e) => e.path === filter)) {
      return [filter];
    }
    return entries.map((e) => e.path);
  });
  const scope = createMemo(() => {
    const roots = activeSearchRoots();
    return { host: props.host, project: roots[0] ?? props.project, roots };
  });
  const searchState = createMemo(() => ({
    scope: scope(),
    connected: isConnected(),
    query: query(),
    caseSensitive: caseSensitive(),
    isRegex: isRegex(),
    maxResults: props.maxResults ?? DEFAULT_MAX_RESULTS,
  }));
  type SearchState = ReturnType<typeof searchState>;
  const requests = createWorkspaceSearchRequests<SearchState>();
  const [result, setResult] = createSignal<{
    submitted: SearchState;
    matches: WorkspaceSearchMatch[];
    isCurrent: (state: SearchState) => boolean;
  }>();
  const currentResult = () => {
    const value = result();
    return value?.submitted.scope === scope() ? value : undefined;
  };
  const replaceAllSnapshot = createMemo(() => {
    if (!isVisible() || replacing() || searching()) return;
    return workspaceReplaceSnapshot(currentResult(), searchState(), replacement());
  });

  createEffect(() => {
    const incoming = props.initialQuery;
    if (typeof incoming === "string" && incoming.length > 0) setQuery(incoming);
  });

  createEffect(() => {
    const visible = isVisible();
    const _focusNonce = props.focusNonce;
    void _focusNonce;
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      if (!isVisible()) return;
      if (resultsRef) resultsRef.scrollTop = scrollTop;
      searchInputRef?.focus({ preventScroll: true });
      searchInputRef?.select();
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });

  createEffect(() => {
    scope();
    setResult(undefined);
    setCollapsed(new Set<string>());
    setSelected(undefined);
    scrollTop = 0;
    if (resultsRef) resultsRef.scrollTop = 0;
  });

  const groups = createMemo<FileMatchGroup[]>(() => {
    const rootLabelsByPath = new Map(rootEntries().map((e) => [e.path, e.label]));
    const map = new Map<string, { path: string; rootPath?: string; rootLabel?: string; items: WorkspaceSearchMatch[] }>();
    for (const item of currentResult()?.matches ?? []) {
      const rootPath = item.rootPath;
      const key = rootPath ? `${rootPath}\0${item.path}` : item.path;
      const existing = map.get(key);
      if (existing) {
        existing.items.push(item);
      } else {
        map.set(key, {
          path: item.path,
          rootPath,
          rootLabel: item.rootLabel ?? (rootPath ? rootLabelsByPath.get(rootPath) : undefined),
          items: [item],
        });
      }
    }
    return [...map.entries()].map(([key, entry]) => {
      const { name, dir } = splitFilePath(entry.path);
      return {
        key,
        path: entry.path,
        rootPath: entry.rootPath,
        rootLabel: entry.rootLabel,
        name,
        dir,
        matches: entry.items,
      };
    });
  });

  const allCollapsed = createMemo(() => {
    const list = groups();
    return list.length > 0 && list.every((g) => collapsed().has(g.key));
  });

  function clearDebounce() {
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }

  async function runSearch(submitted = searchState()) {
    if (!isVisible() || replacing() || submitted !== searchState() || !canSearchWorkspace(submitted)) return;
    clearDebounce();

    const isCurrent = requests.start(submitted);
    setSearching(true);
    setError("");
    try {
      const { scope: submittedScope, connected: _, ...parameters } = submitted;
      const found = await invoke<WorkspaceSearchMatch[]>("search_workspace", {
        host: submittedScope.host,
        project: submittedScope.project,
        roots: submittedScope.roots.length > 1 ? submittedScope.roots : null,
        ...parameters,
      });
      if (!isCurrent(searchState())) return;
      setSelected(undefined);
      setResult({ submitted, matches: Array.isArray(found) ? found : [], isCurrent });
    } catch (err) {
      if (isCurrent(searchState())) setError(zh.runSearch(String(err)));
    } finally {
      if (isCurrent(searchState())) setSearching(false);
    }
  }

  createEffect((previous: SearchState | undefined) => {
    const submitted = searchState();
    clearDebounce();
    if (previous !== submitted) {
      // Invalidate before the debounce, even if the panel is hidden.
      requests.invalidate();
      setSearching(false);
      setError("");
      setNotice("");
      if (!submitted.query.trim()) {
        setResult(undefined);
        setSelected(undefined);
      }
    }
    // Hiding cancels pending work only; dispatched results can still arrive for the current state.
    if (requests.shouldSchedule(submitted, isVisible()) && canSearchWorkspace(submitted) && !replacing()) {
      debounceTimer = setTimeout(() => void runSearch(submitted), 240);
    }
    return submitted;
  });

  onCleanup(() => {
    alive = false;
    requests.invalidate();
    clearDebounce();
  });

  function toggleGroup(path: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function toggleAllGroups() {
    if (allCollapsed()) {
      setCollapsed(new Set<string>());
    } else {
      setCollapsed(new Set(groups().map((g) => g.key)));
    }
  }

  async function handleReplace(target?: { path: string; rootPath?: string }) {
    const snapshot = replaceAllSnapshot();
    const snapshots = workspaceMultiRootReplaceSnapshots(
      currentResult(),
      searchState(),
      replacement(),
      target,
    );
    if (confirming || !snapshot || !snapshots?.length) return;
    const submitted = searchState();
    const totalFiles = snapshots.reduce((sum, item) => sum + item.paths.length, 0);
    const scopeLabel = target === undefined ? zh.scopeLabel2(totalFiles) : zh.scopeLabel(target.path);

    confirming = true;
    let confirmed = false;
    try {
      confirmed = await askConfirm({
        title: target === undefined ? zh.confirmed2 : zh.confirmed,
        message: zh.confirmedMessage(scopeLabel, snapshots[0].query, snapshots[0].replacement),
        confirmLabel: target === undefined ? zh.confirmed4 : zh.confirmed3,
        tone: "warn",
      });
    } finally {
      confirming = false;
    }
    if (!confirmed || !alive || snapshot !== replaceAllSnapshot()) return;

    // Even a partial write or failed refresh must not allow another write from these old results.
    requests.invalidate();
    setReplacing(true);
    setError("");
    setNotice("");
    const isCurrent = () => alive && submitted === searchState() && snapshots[0].replacement === replacement();
    let refresh = false;
    try {
      let filesChanged = 0;
      let replacements = 0;
      for (const payload of snapshots) {
        const res = await invoke<ReplaceResult>("replace_in_workspace", payload);
        filesChanged += res.filesChanged;
        replacements += res.replacements;
      }
      if (!isCurrent()) return;
      setNotice(zh.handleReplace(filesChanged, replacements));
      requests.markRefreshNeeded();
      refresh = true;
    } catch (err) {
      if (isCurrent()) setError(zh.handleReplace2(String(err)));
    } finally {
      if (alive) {
        setReplacing(false);
        if (refresh) void runSearch(submitted);
      }
    }
  }

  function openMatch(match: WorkspaceSearchMatch) {
    const submitted = currentResult()?.submitted;
    if (!submitted || !isVisible() || !isConnected()) return;
    if (resultsRef) scrollTop = resultsRef.scrollTop;
    setSelected(match);
    const resolvedRoot = match.rootPath ?? (submitted.scope.roots.length === 1 ? submitted.scope.roots[0] : undefined);
    props.onOpenMatch(match.path, match.line, match.column, workspaceSearchLiteral(submitted), resolvedRoot);
  }

  const matchCount = () => currentResult()?.matches.length ?? 0;
  const maxLimit = () => currentResult()?.submitted.maxResults ?? searchState().maxResults;

  return (
    <section
      class="ws-panel"
      classList={{ "ws-panel--embedded": isEmbedded() }}
      hidden={!isVisible()}
      aria-label={zh.ariaLabel}
      aria-busy={searching() || replacing()}
    >
      <Show when={!isEmbedded()}>
        <header class="ws-header">
          <div class="ws-title">
            <Search size={ICON_SIZE.sm} />
            <strong>{zh.strong}</strong>
          </div>
          <div class="ws-header-actions">
            <Show when={groups().length > 0}>
              <button
                type="button"
                class="ws-icon-btn"
                title={allCollapsed() ? zh.wsIconBtn : zh.wsIconBtn2}
                aria-label={allCollapsed() ? zh.wsIconBtn : zh.wsIconBtn2}
                onClick={toggleAllGroups}
              >
                {allCollapsed() ? <ChevronsUpDown size={ICON_SIZE.sm} /> : <ChevronsDownUp size={ICON_SIZE.sm} />}
              </button>
            </Show>
            <button
              type="button"
              class="ws-icon-btn"
              title={zh.title}
              aria-label={zh.title}
              disabled={searching() || replacing() || !canSearchWorkspace(searchState())}
              onClick={() => void runSearch()}
            >
              <RefreshCw size={ICON_SIZE.sm} classList={{ spin: searching() }} />
            </button>
            <Show when={props.onClose}>
              <button
                type="button"
                class="ws-icon-btn"
                title={zh.title2}
                aria-label={zh.title2}
                onClick={() => props.onClose?.()}
              >
                <X size={ICON_SIZE.sm} />
              </button>
            </Show>
          </div>
        </header>
      </Show>

      <div class="ws-controls">
        <div class="ws-control-row">
          <button
            type="button"
            class="ws-replace-toggle"
            title={showReplace() ? zh.wsReplaceToggle : zh.wsReplaceToggle2}
            aria-label={showReplace() ? zh.wsReplaceToggle : zh.wsReplaceToggle2}
            aria-expanded={showReplace()}
            onClick={() => setShowReplace((prev) => !prev)}
          >
            {showReplace() ? <ChevronDown size={ICON_SIZE.sm} /> : <ChevronRight size={ICON_SIZE.sm} />}
          </button>

          <div class="ws-input-box">
            <input
              ref={searchInputRef}
              type="text"
              class="ws-input"
              placeholder={zh.placeholder}
              aria-label={zh.ariaLabel2}
              value={query()}
              disabled={!isConnected()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (isCompositionKey(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void runSearch();
                } else if (e.key === "Escape" && !isEmbedded() && props.onClose) {
                  e.preventDefault();
                  props.onClose();
                }
              }}
            />
            <div class="ws-input-flags">
              <button
                type="button"
                class="ws-flag-btn"
                classList={{ active: caseSensitive() }}
                title={commonText.caseSensitive}
                aria-label={commonText.caseSensitive}
                aria-pressed={caseSensitive()}
                onClick={() => setCaseSensitive((prev) => !prev)}
              >
                Aa
              </button>
              <button
                type="button"
                class="ws-flag-btn"
                classList={{ active: isRegex() }}
                title={zh.title4}
                aria-label={zh.title4}
                aria-pressed={isRegex()}
                onClick={() => setIsRegex((prev) => !prev)}
              >
                .*
              </button>
            </div>
          </div>
        </div>

        <Show when={showReplace()}>
          <div class="ws-control-row ws-replace-row">
            <span class="ws-replace-spacer" aria-hidden="true">
              <Replace size={ICON_SIZE.xs} />
            </span>
            <div class="ws-input-box">
              <input
                type="text"
                class="ws-input"
                placeholder={zh.placeholder2}
                aria-label={zh.ariaLabel3}
                value={replacement()}
                disabled={!isConnected() || replacing()}
                onInput={(e) => setReplacement(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (isCompositionKey(e)) return;
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    void handleReplace();
                  }
                }}
              />
            </div>
            <Show when={!isEmbedded()}>
              <button
                type="button"
                class="ws-replace-all-btn"
                title={
                  isRegex()
                    ? zh.wsReplaceAllBtn
                    : zh.wsReplaceAllBtn2
                }
                disabled={!replaceAllSnapshot()}
                onClick={() => void handleReplace()}
              >
                <ReplaceAll size={ICON_SIZE.xs} />
                <span>{zh.confirmed4}</span>
              </button>
            </Show>
          </div>
          <Show when={isEmbedded()}>
            <div class="ws-replace-actions">
              <button
                type="button"
                class="ws-replace-all-btn"
                title={
                  isRegex()
                    ? zh.wsReplaceAllBtn
                    : zh.wsReplaceAllBtn2
                }
                disabled={!replaceAllSnapshot()}
                onClick={() => void handleReplace()}
              >
                <ReplaceAll size={ICON_SIZE.xs} />
                <span>{zh.confirmed4}</span>
              </button>
            </div>
          </Show>
          <Show when={isRegex()}>
            <div class="ws-regex-note">
              {zh.wsRegexNote}<code>.*</code>{zh.wsRegexNote2}
            </div>
          </Show>
        </Show>
      </div>

      <Show when={isMultiRoot()}>
        <div class="ws-root-filter" role="group" aria-label="按工作区目录筛选">
          <button
            type="button"
            class="ws-root-chip"
            classList={{ active: rootFilter() === "all" }}
            onClick={() => setRootFilter("all")}
          >
            全部目录 ({rootEntries().length})
          </button>
          <For each={rootEntries()}>
            {(entry) => (
              <button
                type="button"
                class="ws-root-chip"
                classList={{ active: rootFilter() === entry.path }}
                title={entry.path}
                onClick={() => setRootFilter(entry.path)}
              >
                {entry.label}
              </button>
            )}
          </For>
        </div>
      </Show>

      <Show when={error()}>
        <div class="ws-banner error" role="alert">
          <span>{error()}</span>
          <button type="button" class="ws-icon-btn" aria-label={commonText.dismissNotice} onClick={() => setError("")}>
            <X size={ICON_SIZE.xs} />
          </button>
        </div>
      </Show>

      <Show when={notice()}>
        <div class="ws-banner success" role="status">
          <span>{notice()}</span>
          <button type="button" class="ws-icon-btn" aria-label={commonText.dismissNotice} onClick={() => setNotice("")}>
            <X size={ICON_SIZE.xs} />
          </button>
        </div>
      </Show>

      <Show when={currentResult() || searching() || (isEmbedded() && canSearchWorkspace(searchState()))}>
        <div class="ws-summary">
          <span class="ws-summary-text">
            <Show
              when={!searching()}
              fallback={<span>{zh.span}</span>}
            >
              <Show when={currentResult()} fallback={<span>{zh.strong}</span>}>
                {zh.span2}{matchCount()}{zh.span3}{groups().length}{zh.span4}
                <Show when={matchCount() >= maxLimit()}>
                  <span class="ws-truncated">{zh.wsTruncated}{maxLimit()}{zh.wsTruncated2}</span>
                </Show>
              </Show>
            </Show>
          </span>
          <Show when={isEmbedded()}>
            <div class="ws-summary-actions">
              <Show when={groups().length > 0}>
                <button
                  type="button"
                  class="ws-icon-btn"
                  title={allCollapsed() ? zh.wsIconBtn : zh.wsIconBtn2}
                  aria-label={allCollapsed() ? zh.wsIconBtn : zh.wsIconBtn2}
                  onClick={toggleAllGroups}
                >
                  {allCollapsed() ? <ChevronsUpDown size={ICON_SIZE.xs} /> : <ChevronsDownUp size={ICON_SIZE.xs} />}
                </button>
              </Show>
              <button
                type="button"
                class="ws-icon-btn"
                title={zh.title}
                aria-label={zh.title}
                disabled={searching() || replacing() || !canSearchWorkspace(searchState())}
                onClick={() => void runSearch()}
              >
                <RefreshCw size={ICON_SIZE.xs} classList={{ spin: searching() }} />
              </button>
            </div>
          </Show>
        </div>
      </Show>

      <div
        class="ws-results"
        ref={resultsRef}
        onScroll={(event) => {
          if (isVisible()) scrollTop = event.currentTarget.scrollTop;
        }}
      >
        <Show
          when={isConnected()}
          fallback={<div class="ws-empty">{zh.wsEmpty}</div>}
        >
          <Show
            when={groups().length > 0}
            fallback={
              <div class="ws-empty">
                {searching()
                  ? zh.wsEmpty2
                  : currentResult()
                    ? zh.wsEmpty3
                    : zh.wsEmpty4}
              </div>
            }
          >
            <For each={groups()}>
              {(group) => {
                const isCollapsed = () => collapsed().has(group.key);
                const submitted = currentResult()!.submitted;
                return (
                  <div class="ws-group">
                    <div class="ws-group-header">
                      <button
                        type="button"
                        class="ws-group-toggle"
                        aria-expanded={!isCollapsed()}
                        title={group.rootPath ? `${group.rootPath}/${group.path}` : group.path}
                        onClick={() => toggleGroup(group.key)}
                      >
                        {isCollapsed() ? <ChevronRight size={ICON_SIZE.xs} /> : <ChevronDown size={ICON_SIZE.xs} />}
                        <FileTypeIcon name={group.name} size={14} />
                        <Show when={isMultiRoot() && group.rootLabel}>
                          <span class="ws-group-root-badge" title={group.rootPath}>{group.rootLabel}</span>
                        </Show>
                        <span class="ws-group-name">{group.name}</span>
                        <Show when={group.dir}>
                          <span class="ws-group-dir">{group.dir}</span>
                        </Show>
                        <span class="ws-group-count">{group.matches.length}</span>
                      </button>
                      <Show when={showReplace() && !isRegex()}>
                        <button
                          type="button"
                          class="ws-group-replace-btn"
                          title={zh.title5(group.name)}
                          aria-label={zh.ariaLabel5(group.name)}
                          disabled={!replaceAllSnapshot()}
                          onClick={() => void handleReplace({ path: group.path, rootPath: group.rootPath })}
                        >
                          <Replace size={ICON_SIZE.xs} />
                        </button>
                      </Show>
                    </div>
                    <Show when={!isCollapsed()}>
                      <div class="ws-group-matches">
                        <For each={group.matches}>
                          {(match) => (
                            <button
                              type="button"
                              class="ws-match-row"
                              title={zh.title6(match.path, match.line, match.column)}
                              aria-current={selected() === match ? "true" : undefined}
                              onClick={() => openMatch(match)}
                            >
                              <span class="ws-match-line">{match.line}</span>
                              <code class="ws-match-preview">
                                {renderMatchPreview(match.preview, submitted.query, submitted.caseSensitive, submitted.isRegex)}
                              </code>
                            </button>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </Show>
        </Show>
      </div>
    </section>
  );
}
