import {
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  Folder,
  Loader2,
  MessageSquare,
  Search,
  Server,
  X,
} from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import "./GlobalSearchModal.css";
import { globalSearchModalText as zh } from "../locales/zh-CN";

export type SearchableConversationItem = {
  cascadeId: string;
  hostAlias: string;
  hostLabel?: string;
  projectPath: string;
  projectName?: string;
  title: string;
  updatedAt?: string | null;
  archived?: boolean;
};

export type GlobalSearchResultItem = {
  id: string;
  cascadeId: string;
  hostAlias: string;
  hostLabel?: string;
  projectPath: string;
  projectName?: string;
  title: string;
  snippet?: string;
  codeSnippet?: string;
  updatedAt?: string | null;
  source?: "local" | "remote";
};

export type GlobalSearchModalProps = {
  open: boolean;
  onClose: () => void;
  onRequestOpen?: () => void;
  cachedConversations?: readonly SearchableConversationItem[];
  onSearch?: (
    query: string,
    signal: AbortSignal,
  ) => Promise<GlobalSearchResultItem[]>;
  onSelectResult: (result: GlobalSearchResultItem) => void;
  onCopySnippet?: (
    text: string,
    result: GlobalSearchResultItem,
  ) => void | Promise<void>;
  debounceMs?: number;
  placeholder?: string;
  enableShortcut?: boolean;
};

const DEFAULT_DEBOUNCE_MS = 220;
const UNTITLED_LABEL = zh.untitledLabel;
const MAX_EMPTY_RECENT = 8;

function pathBasename(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, "");
  if (!cleaned) return rawPath || "/";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : cleaned;
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedText(text: string, query: string): JSX.Element {
  const trimmed = query.trim();
  if (!trimmed) return text;

  const tokens = trimmed
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .slice(0, 6);
  if (tokens.length === 0) return text;

  const pattern = new RegExp(`(${tokens.map(escapeRegExp).join("|")})`, "gi");
  const segments = text.split(pattern);
  if (segments.length <= 1) return text;

  const lowerTokens = tokens.map((t) => t.toLowerCase());
  return (
    <>
      {segments.map((part) => {
        if (!part) return null;
        const isHit = lowerTokens.includes(part.toLowerCase());
        return isHit ? <mark class="ag-gsearch-mark">{part}</mark> : part;
      })}
    </>
  );
}

async function copyToClipboard(text: string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Ignore clipboard write errors in restricted webview contexts.
  }
}

export function GlobalSearchModal(props: GlobalSearchModalProps): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [remoteResults, setRemoteResults] = createSignal<GlobalSearchResultItem[]>([]);
  const [searching, setSearching] = createSignal(false);
  const [searchError, setSearchError] = createSignal<string | null>(null);
  const [activeIndex, setActiveIndex] = createSignal(0);
  const [copiedId, setCopiedId] = createSignal<string | null>(null);

  let inputRef: HTMLInputElement | undefined;
  let listRef: HTMLDivElement | undefined;
  let requestSeq = 0;
  let copyTimer: number | undefined;

  onMount(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (props.enableShortcut === false) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        if (props.open) {
          inputRef?.focus();
          inputRef?.select();
        } else {
          props.onRequestOpen?.();
        }
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    onCleanup(() => {
      window.removeEventListener("keydown", handleGlobalKeyDown);
      if (copyTimer !== undefined) {
        window.clearTimeout(copyTimer);
      }
    });
  });

  // Reset & focus when modal opens
  createEffect(() => {
    if (!props.open) {
      setSearching(false);
      setSearchError(null);
      return;
    }
    setActiveIndex(0);
    queueMicrotask(() => {
      inputRef?.focus();
      inputRef?.select();
    });
  });

  // Instant local cached title filtering
  const localMatches = createMemo<GlobalSearchResultItem[]>(() => {
    const cached = props.cachedConversations ?? [];
    if (cached.length === 0) return [];

    const raw = query().trim().toLowerCase();
    if (!raw) {
      return cached
        .filter((item) => !item.archived)
        .slice(0, MAX_EMPTY_RECENT)
        .map((item) => ({
          id: `local:${item.hostAlias}:${item.cascadeId}`,
          cascadeId: item.cascadeId,
          hostAlias: item.hostAlias,
          hostLabel: item.hostLabel,
          projectPath: item.projectPath,
          projectName: item.projectName,
          title: item.title || UNTITLED_LABEL,
          updatedAt: item.updatedAt,
          source: "local" as const,
        }));
    }

    const terms = raw.split(/\s+/).filter(Boolean);
    const matches: GlobalSearchResultItem[] = [];
    for (const item of cached) {
      const title = item.title || UNTITLED_LABEL;
      const projName = item.projectName || pathBasename(item.projectPath);
      const hostName = item.hostLabel || item.hostAlias;
      const haystack = `${title} ${projName} ${item.projectPath} ${hostName} ${item.cascadeId}`.toLowerCase();
      if (terms.every((term) => haystack.includes(term))) {
        matches.push({
          id: `local:${item.hostAlias}:${item.cascadeId}`,
          cascadeId: item.cascadeId,
          hostAlias: item.hostAlias,
          hostLabel: item.hostLabel,
          projectPath: item.projectPath,
          projectName: item.projectName,
          title,
          updatedAt: item.updatedAt,
          source: "local",
        });
      }
    }
    return matches;
  });

  // Debounced deep search calling props.onSearch
  createEffect(() => {
    if (!props.open) return;
    const raw = query().trim();
    const searchFn = props.onSearch;

    if (!raw || !searchFn) {
      setRemoteResults([]);
      setSearching(false);
      setSearchError(null);
      return;
    }

    const currentSeq = ++requestSeq;
    const controller = new AbortController();
    const delay = Math.max(0, props.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    setSearching(true);
    setSearchError(null);

    const timerId = window.setTimeout(() => {
      void searchFn(raw, controller.signal)
        .then((items) => {
          if (currentSeq !== requestSeq || controller.signal.aborted) return;
          setRemoteResults(
            items.map((item) => ({ ...item, source: item.source ?? "remote" })),
          );
          setSearching(false);
        })
        .catch((err: unknown) => {
          if (currentSeq !== requestSeq || controller.signal.aborted) return;
          const message = err instanceof Error ? err.message : String(err ?? zh.message);
          setSearchError(message);
          setSearching(false);
        });
    }, delay);

    onCleanup(() => {
      window.clearTimeout(timerId);
      controller.abort();
    });
  });

  // Merge remote (rich snippet) and local instant matches, deduplicating by host+cascadeId
  const combinedResults = createMemo<GlobalSearchResultItem[]>(() => {
    const remote = remoteResults();
    const local = localMatches();
    if (!query().trim()) return local;

    const merged: GlobalSearchResultItem[] = [];
    const seen = new Set<string>();

    for (const item of remote) {
      const key = `${item.hostAlias}::${item.cascadeId}`;
      seen.add(key);
      merged.push(item);
    }
    for (const item of local) {
      const key = `${item.hostAlias}::${item.cascadeId}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  });

  createEffect(() => {
    const len = combinedResults().length;
    setActiveIndex((prev) => {
      if (len === 0) return -1;
      if (prev < 0 || prev >= len) return 0;
      return prev;
    });
  });

  function scrollActiveIntoView(index: number): void {
    if (!listRef || index < 0) return;
    const el = listRef.querySelector<HTMLElement>(`[data-result-index="${index}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }

  function selectResult(result: GlobalSearchResultItem): void {
    props.onSelectResult(result);
    props.onClose();
  }

  function handleCopy(event: MouseEvent, result: GlobalSearchResultItem): void {
    event.stopPropagation();
    const payload = result.codeSnippet || result.snippet || result.title;
    if (props.onCopySnippet) {
      void props.onCopySnippet(payload, result);
    } else {
      void copyToClipboard(payload);
    }
    setCopiedId(result.id);
    if (copyTimer !== undefined) {
      window.clearTimeout(copyTimer);
    }
    copyTimer = window.setTimeout(() => {
      setCopiedId(null);
      copyTimer = undefined;
    }, 1500);
  }

  function handleKeyDown(event: KeyboardEvent): void {
    const list = combinedResults();
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (list.length === 0) return;
      const next = (activeIndex() + 1) % list.length;
      setActiveIndex(next);
      scrollActiveIntoView(next);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (list.length === 0) return;
      const next = (activeIndex() - 1 + list.length) % list.length;
      setActiveIndex(next);
      scrollActiveIntoView(next);
      return;
    }
    if (event.key === "Enter") {
      const idx = activeIndex();
      const chosen = idx >= 0 ? list[idx] : list[0];
      if (chosen) {
        event.preventDefault();
        selectResult(chosen);
      }
    }
  }

  return (
    <Show when={props.open}>
      <Portal>
        <div
          class="ag-gsearch-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              props.onClose();
            }
          }}
        >
          <div
            class="ag-gsearch-modal"
            role="dialog"
            aria-modal="true"
            aria-label={zh.ariaLabel}
            onKeyDown={handleKeyDown}
          >
            <div class="ag-gsearch-header">
              <Search size={16} class="ag-gsearch-icon" aria-hidden="true" />
              <input
                ref={(el) => {
                  inputRef = el;
                }}
                type="text"
                class="ag-gsearch-input"
                placeholder={props.placeholder ?? zh.agGsearchInput}
                aria-label={zh.ariaLabel2}
                value={query()}
                onInput={(e) => {
                  setQuery(e.currentTarget.value);
                  setActiveIndex(0);
                }}
              />
              <Show when={searching()}>
                <Loader2 size={14} class="ag-gsearch-spinner" aria-label={zh.ariaLabel3} />
              </Show>
              <Show when={query().length > 0}>
                <button
                  type="button"
                  class="ag-gsearch-clear"
                  title={zh.title}
                  aria-label={zh.title}
                  onClick={() => {
                    setQuery("");
                    setRemoteResults([]);
                    setSearchError(null);
                    inputRef?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              </Show>
              <kbd class="ag-gsearch-esc">Esc</kbd>
            </div>

            <Show when={searchError()}>
              {(errMsg) => <div class="ag-gsearch-error">{errMsg()}</div>}
            </Show>

            <div
              ref={(el) => {
                listRef = el;
              }}
              class="ag-gsearch-results"
              role="listbox"
              aria-label={zh.ariaLabel4}
            >
              <Show
                when={combinedResults().length > 0}
                fallback={
                  <div class="ag-gsearch-empty">
                    <Show
                      when={query().trim().length > 0}
                      fallback={<span>{zh.span}</span>}
                    >
                      <span>{searching() ? zh.span2 : zh.span3}</span>
                    </Show>
                  </div>
                }
              >
                <div class="ag-gsearch-section-label">
                  <span>
                    {query().trim().length > 0
                      ? zh.span4(combinedResults().length)
                      : zh.span5}
                  </span>
                </div>

                <For each={combinedResults()}>
                  {(item, index) => {
                    const isSelected = () => activeIndex() === index();
                    const isCopied = () => copiedId() === item.id;
                    const projectLabel = () =>
                      item.projectName || pathBasename(item.projectPath);
                    const hostText = () => item.hostLabel || item.hostAlias;
                    const hasCopyable = () => Boolean(item.codeSnippet || item.snippet);

                    return (
                      <div
                        data-result-index={index()}
                        role="option"
                        aria-selected={isSelected()}
                        class="ag-gsearch-item"
                        classList={{ "is-active": isSelected() }}
                        onMouseEnter={() => setActiveIndex(index())}
                        onClick={() => selectResult(item)}
                      >
                        <div class="ag-gsearch-item-main">
                          <div class="ag-gsearch-item-top">
                            <MessageSquare size={13} class="ag-gsearch-item-icon" />
                            <span class="ag-gsearch-item-title">
                              {renderHighlightedText(item.title || UNTITLED_LABEL, query())}
                            </span>
                            <div class="ag-gsearch-badges">
                              <span class="ag-gsearch-badge is-host" title={item.hostAlias}>
                                <Server size={10} />
                                <span>{hostText()}</span>
                              </span>
                              <Show when={item.projectPath}>
                                <span class="ag-gsearch-badge is-project" title={item.projectPath}>
                                  <Folder size={10} />
                                  <span>{projectLabel()}</span>
                                </span>
                              </Show>
                            </div>
                          </div>

                          <Show when={item.snippet}>
                            {(snippet) => (
                              <p class="ag-gsearch-snippet">
                                {renderHighlightedText(snippet(), query())}
                              </p>
                            )}
                          </Show>

                          <Show when={item.codeSnippet}>
                            {(code) => (
                              <pre class="ag-gsearch-code">
                                <Code2 size={11} class="ag-gsearch-code-icon" />
                                <code>{renderHighlightedText(code(), query())}</code>
                              </pre>
                            )}
                          </Show>
                        </div>

                        <div class="ag-gsearch-item-actions">
                          <Show when={hasCopyable()}>
                            <button
                              type="button"
                              class="ag-gsearch-action-btn"
                              classList={{ "is-copied": isCopied() }}
                              title={item.codeSnippet ? zh.agGsearchActionBtn : zh.agGsearchActionBtn2}
                              aria-label={item.codeSnippet ? zh.agGsearchActionBtn : zh.agGsearchActionBtn2}
                              onClick={(e) => handleCopy(e, item)}
                            >
                              <Show when={isCopied()} fallback={<Copy size={12} />}>
                                <Check size={12} />
                              </Show>
                              <span>{isCopied() ? zh.span6 : zh.span7}</span>
                            </button>
                          </Show>

                          <button
                            type="button"
                            class="ag-gsearch-action-btn is-jump"
                            title={zh.title2}
                            aria-label={zh.title2}
                            onClick={(e) => {
                              e.stopPropagation();
                              selectResult(item);
                            }}
                          >
                            <span>{zh.span8}</span>
                            <ArrowUpRight size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </Show>
            </div>

            <div class="ag-gsearch-footer">
              <span class="ag-gsearch-hint">
                <kbd>↑</kbd>
                <kbd>↓</kbd>
                <span>{zh.span9}</span>
              </span>
              <span class="ag-gsearch-hint">
                <kbd>Enter</kbd>
                <span>{zh.span10}</span>
              </span>
              <span class="ag-gsearch-hint">
                <kbd>Ctrl</kbd>
                <kbd>Alt</kbd>
                <kbd>F</kbd>
                <span>{zh.span11}</span>
              </span>
            </div>
          </div>
        </div>
      </Portal>
    </Show>
  );
}
