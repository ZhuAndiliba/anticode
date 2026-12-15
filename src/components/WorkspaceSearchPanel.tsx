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
      setError(`搜索失败：${String(err)}`);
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
        ? `文件「${targetPaths[0]}」`
        : `当前工作区中的 ${groups().length} 个匹配文件`;

    const confirmed = await askConfirm({
      title: targetPaths ? "确认替换文件内匹配项" : "确认工作区全部替换",
      message: `将${scopeLabel}中所有「${q}」替换为「${replacement()}」？此操作会直接修改文件内容，请确认后再继续。`,
      confirmLabel: targetPaths ? "替换此文件" : "全部替换",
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
      setNotice(`已在 ${res.filesChanged} 个文件中完成 ${res.replacements} 处替换`);
      await runSearch(q);
    } catch (err) {
      setError(`替换失败：${String(err)}`);
    } finally {
      setReplacing(false);
    }
  }

  const maxLimit = () => props.maxResults ?? DEFAULT_MAX_RESULTS;

  return (
    <section
      class="ws-panel"
      hidden={!isVisible()}
      aria-label="工作区搜索与替换"
      aria-busy={searching() || replacing()}
    >
      <header class="ws-header">
        <div class="ws-title">
          <Search size={14} />
          <strong>工作区搜索</strong>
        </div>
        <div class="ws-header-actions">
          <Show when={groups().length > 0}>
            <button
              type="button"
              class="ws-icon-btn"
              title={allCollapsed() ? "全部展开" : "全部折叠"}
              aria-label={allCollapsed() ? "全部展开" : "全部折叠"}
              onClick={toggleAllGroups}
            >
              {allCollapsed() ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}
            </button>
          </Show>
          <button
            type="button"
            class="ws-icon-btn"
            title="重新搜索"
            aria-label="重新搜索"
            disabled={!query().trim() || searching() || !isConnected()}
            onClick={() => void runSearch()}
          >
            <RefreshCw size={14} classList={{ spin: searching() }} />
          </button>
          <Show when={props.onClose}>
            <button
              type="button"
              class="ws-icon-btn"
              title="关闭搜索面板"
              aria-label="关闭搜索面板"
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
            title={showReplace() ? "收起替换栏" : "展开替换栏"}
            aria-label={showReplace() ? "收起替换栏" : "展开替换栏"}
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
              placeholder="在当前项目中搜索内容…"
              aria-label="搜索内容"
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
                title="区分大小写"
                aria-label="区分大小写"
                aria-pressed={caseSensitive()}
                onClick={() => setCaseSensitive((prev) => !prev)}
              >
                Aa
              </button>
              <button
                type="button"
                class="ws-flag-btn"
                classList={{ active: isRegex() }}
                title="使用正则表达式"
                aria-label="使用正则表达式"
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
                placeholder="替换为…"
                aria-label="替换内容"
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
                  ? "替换暂仅支持纯文本匹配，请先关闭正则表达式"
                  : "替换所有匹配文件中的结果"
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
              <span>全部替换</span>
            </button>
          </div>
          <Show when={isRegex()}>
            <div class="ws-regex-note">
              批量替换仅支持字面量匹配，请关闭 <code>.*</code> 正则开关后执行替换。
            </div>
          </Show>
        </Show>
      </div>

      <Show when={error()}>
        <div class="ws-banner error" role="alert">
          <span>{error()}</span>
          <button type="button" class="ws-icon-btn" aria-label="关闭提示" onClick={() => setError("")}>
            <X size={13} />
          </button>
        </div>
      </Show>

      <Show when={notice()}>
        <div class="ws-banner success" role="status">
          <span>{notice()}</span>
          <button type="button" class="ws-icon-btn" aria-label="关闭提示" onClick={() => setNotice("")}>
            <X size={13} />
          </button>
        </div>
      </Show>

      <Show when={hasSearched() || searching()}>
        <div class="ws-summary">
          <Show
            when={!searching()}
            fallback={<span>正在搜索工作区…</span>}
          >
            <span>
              找到 {matches().length} 条结果（{groups().length} 个文件）
              <Show when={matches().length >= maxLimit()}>
                <span class="ws-truncated">，已达展示上限 {maxLimit()} 条</span>
              </Show>
            </span>
          </Show>
        </div>
      </Show>

      <div class="ws-results">
        <Show
          when={isConnected()}
          fallback={<div class="ws-empty">请先连接客户端并选择项目后再使用全局搜索</div>}
        >
          <Show
            when={groups().length > 0}
            fallback={
              <div class="ws-empty">
                {searching()
                  ? "正在检索文件内容…"
                  : hasSearched()
                    ? "没有找到匹配的内容"
                    : "输入关键词在当前项目所有文本文件中搜索"}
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
                          title={`替换 ${group.name} 中的所有匹配项`}
                          aria-label={`替换 ${group.name} 中的匹配项`}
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
                              title={`${match.path} 第 ${match.line} 行第 ${match.column} 列`}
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
