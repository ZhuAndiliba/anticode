import { invoke } from "@tauri-apps/api/core";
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
import "./WorkspaceSearchPanel.css";
import { workspaceSearchPanelText as zh } from "../locales/zh-CN";

export type WorkspaceSearchMatch = {
  path: string;
  line: number;
  column: number;
  preview: string;
};

export type ReplaceResult = {
  filesChanged: number;
  replacements: number;
};

export type WorkspaceSearchPanelProps = {
  host: string;
  project: string;
  visible?: boolean;
  connected?: boolean;
  initialQuery?: string;
  maxResults?: number;
  onOpenMatch: (path: string, line: number, column: number) => void;
  onClose?: () => void;
};

type FileMatchGroup = {
  path: string;
  name: string;
  dir: string;
  matches: WorkspaceSearchMatch[];
};

const DEFAULT_MAX_RESULTS = 500;

function splitFilePath(raw: string): { name: string; dir: string } {
  const norm = raw.replace(/\\/g, "/");
  const slash = norm.lastIndexOf("/");
  if (slash < 0) return { name: norm, dir: "" };
  return { name: norm.slice(slash + 1), dir: norm.slice(0, slash) };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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
  const [matches, setMatches] = createSignal<WorkspaceSearchMatch[]>([]);
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
  const [searching, setSearching] = createSignal(false);
  const [replacing, setReplacing] = createSignal(false);
  const [hasSearched, setHasSearched] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");

  let searchInputRef: HTMLInputElement | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let searchSeq = 0;

  const isVisible = () => props.visible !== false;
  const isConnected = () => props.connected !== false;

  // Apply external initialQuery updates
  createEffect(() => {
    const incoming = props.initialQuery;
    if (typeof incoming === "string" && incoming.length > 0) {
      setQuery(incoming);
    }
  });

  // Focus input when panel becomes visible
  createEffect(() => {
    if (isVisible()) {
      requestAnimationFrame(() => {
        searchInputRef?.focus();
        searchInputRef?.select();
      });
    }
  });

  // Clear results when host or project changes
  createEffect(() => {
    void props.host;
    void props.project;
    setMatches([]);
    setCollapsed(new Set<string>());
    setHasSearched(false);
    setError("");
    setNotice("");
  });

  const groups = createMemo<FileMatchGroup[]>(() => {
    const map = new Map<string, WorkspaceSearchMatch[]>();
    for (const item of matches()) {
      const key = item.path.replace(/\\/g, "/");
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    }
    return [...map.entries()].map(([path, items]) => {
      const { name, dir } = splitFilePath(path);
      return { path, name, dir, matches: items };
    });
  });

  const allCollapsed = createMemo(() => {
    const list = groups();
    return list.length > 0 && list.every((g) => collapsed().has(g.path));
  });

  async function runSearch(immediateQuery?: string) {
    const q = immediateQuery ?? query();
    if (!q.trim()) {
      searchSeq++;
      setMatches([]);
      setHasSearched(false);
      setError("");
      setSearching(false);
      return;
    }
    if (!props.host || !props.project || !isConnected()) {
      return;
    }

    const token = ++searchSeq;
    setSearching(true);
    setError("");
    try {
      const result = await invoke<WorkspaceSearchMatch[]>("search_workspace", {
        host: props.host,
        project: props.project,
        query: q,
        caseSensitive: caseSensitive(),
        isRegex: isRegex(),
        maxResults: props.maxResults ?? DEFAULT_MAX_RESULTS,
      });
      if (token !== searchSeq) return;
      setMatches(Array.isArray(result) ? result : []);
      setHasSearched(true);
    } catch (err) {
      if (token !== searchSeq) return;
      setError(zh.runSearch(String(err)));
    } finally {
      if (token === searchSeq) setSearching(false);
    }
  }

  // Debounced auto-search on query or option changes
  createEffect(() => {
    const q = query();
    void caseSensitive();
    void isRegex();
    const visible = isVisible();
    const connected = isConnected();
    void props.host;
    void props.project;

    if (debounceTimer) clearTimeout(debounceTimer);
    if (!visible || !connected) return;
    if (!q.trim()) {
      setMatches([]);
      setHasSearched(false);
      setError("");
      return;
    }
    debounceTimer = setTimeout(() => {
      void runSearch(q);
    }, 240);
  });

  onCleanup(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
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
      setCollapsed(new Set(groups().map((g) => g.path)));
    }
  }

  async function handleReplace(targetPaths?: string[]) {
    const q = query();
    if (!q || replacing() || isRegex() || !isConnected()) return;

    const scopeLabel =
      targetPaths && targetPaths.length === 1
        ? zh.scopeLabel(targetPaths[0])
        : zh.scopeLabel2(groups().length);

    const confirmed = await askConfirm({
      title: targetPaths ? zh.confirmed : zh.confirmed2,
      message: zh.confirmedMessage(scopeLabel, q, replacement()),
      confirmLabel: targetPaths ? zh.confirmed3 : zh.confirmed4,
      tone: "warn",
    });
    if (!confirmed) return;

    setReplacing(true);
    setError("");
    setNotice("");
    try {
      const res = await invoke<ReplaceResult>("replace_in_workspace", {
        host: props.host,
        project: props.project,
        query: q,
        replacement: replacement(),
        paths: targetPaths ?? null,
        caseSensitive: caseSensitive(),
      });
      setNotice(zh.handleReplace(res.filesChanged, res.replacements));
      await runSearch(q);
    } catch (err) {
      setError(zh.handleReplace2(String(err)));
    } finally {
      setReplacing(false);
    }
  }

  const maxLimit = () => props.maxResults ?? DEFAULT_MAX_RESULTS;

  return (
    <section
      class="ws-panel"
      hidden={!isVisible()}
      aria-label={zh.ariaLabel}
      aria-busy={searching() || replacing()}
    >
      <header class="ws-header">
        <div class="ws-title">
          <Search size={14} />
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
              {allCollapsed() ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}
            </button>
          </Show>
          <button
            type="button"
            class="ws-icon-btn"
            title={zh.title}
            aria-label={zh.title}
            disabled={!query().trim() || searching() || !isConnected()}
            onClick={() => void runSearch()}
          >
            <RefreshCw size={14} classList={{ spin: searching() }} />
          </button>
          <Show when={props.onClose}>
            <button
              type="button"
              class="ws-icon-btn"
              title={zh.title2}
              aria-label={zh.title2}
              onClick={() => props.onClose?.()}
            >
              <X size={14} />
            </button>
          </Show>
        </div>
      </header>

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
            {showReplace() ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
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
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setNotice("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (debounceTimer) clearTimeout(debounceTimer);
                  void runSearch();
                } else if (e.key === "Escape" && props.onClose) {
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
                title={zh.title3}
                aria-label={zh.title3}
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
              <Replace size={13} />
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
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    void handleReplace();
                  }
                }}
              />
            </div>
            <button
              type="button"
              class="ws-replace-all-btn"
              title={
                isRegex()
                  ? zh.wsReplaceAllBtn
                  : zh.wsReplaceAllBtn2
              }
              disabled={
                !isConnected() ||
                replacing() ||
                !query().trim() ||
                groups().length === 0 ||
                isRegex()
              }
              onClick={() => void handleReplace()}
            >
              <ReplaceAll size={13} />
              <span>{zh.confirmed4}</span>
            </button>
          </div>
          <Show when={isRegex()}>
            <div class="ws-regex-note">
              {zh.wsRegexNote}<code>.*</code>{zh.wsRegexNote2}
            </div>
          </Show>
        </Show>
      </div>

      <Show when={error()}>
        <div class="ws-banner error" role="alert">
          <span>{error()}</span>
          <button type="button" class="ws-icon-btn" aria-label={zh.ariaLabel4} onClick={() => setError("")}>
            <X size={13} />
          </button>
        </div>
      </Show>

      <Show when={notice()}>
        <div class="ws-banner success" role="status">
          <span>{notice()}</span>
          <button type="button" class="ws-icon-btn" aria-label={zh.ariaLabel4} onClick={() => setNotice("")}>
            <X size={13} />
          </button>
        </div>
      </Show>

      <Show when={hasSearched() || searching()}>
        <div class="ws-summary">
          <Show
            when={!searching()}
            fallback={<span>{zh.span}</span>}
          >
            <span>
              {zh.span2}{matches().length}{zh.span3}{groups().length}{zh.span4}
              <Show when={matches().length >= maxLimit()}>
                <span class="ws-truncated">{zh.wsTruncated}{maxLimit()}{zh.wsTruncated2}</span>
              </Show>
            </span>
          </Show>
        </div>
      </Show>

      <div class="ws-results">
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
                  : hasSearched()
                    ? zh.wsEmpty3
                    : zh.wsEmpty4}
              </div>
            }
          >
            <For each={groups()}>
              {(group) => {
                const isCollapsed = () => collapsed().has(group.path);
                return (
                  <div class="ws-group">
                    <div class="ws-group-header">
                      <button
                        type="button"
                        class="ws-group-toggle"
                        aria-expanded={!isCollapsed()}
                        title={group.path}
                        onClick={() => toggleGroup(group.path)}
                      >
                        {isCollapsed() ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                        <FileTypeIcon name={group.name} size={15} />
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
                          disabled={replacing()}
                          onClick={() => void handleReplace([group.path])}
                        >
                          <Replace size={12} />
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
                              onClick={() => props.onOpenMatch(match.path, match.line, match.column)}
                            >
                              <span class="ws-match-line">{match.line}</span>
                              <code class="ws-match-preview">
                                {renderMatchPreview(match.preview, query(), caseSensitive(), isRegex())}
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
