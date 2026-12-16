import { invoke } from "@tauri-apps/api/core";
import { RefreshCw, Search, X } from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { FileTypeIcon } from "./FileTypeIcon";
import "./QuickOpenModal.css";
import { commonText, quickOpenModalText as zh } from "../locales/zh-CN";

export type QuickOpenModalProps = {
  open: boolean;
  host: string;
  project: string;
  files?: readonly string[];
  recentFiles?: readonly string[];
  limit?: number;
  onSelectFile: (path: string) => void;
  onClose: () => void;
};

export type FuzzyMatchResult = {
  path: string;
  score: number;
  indices: number[];
  recent?: boolean;
};

const MAX_RENDERED_RESULTS = 80;

function splitPathParts(raw: string): { dir: string; base: string; baseOffset: number } {
  const normalized = raw.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) {
    return { dir: "", base: normalized, baseOffset: 0 };
  }
  return {
    dir: normalized.slice(0, slash),
    base: normalized.slice(slash + 1),
    baseOffset: slash + 1,
  };
}

function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  const curr = text[index];
  if (prev === "/" || prev === "\\" || prev === "-" || prev === "_" || prev === "." || prev === " ") {
    return true;
  }
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

/**
 * Fast subsequence fuzzy matcher with VS Code-style scoring:
 * favors basename matches, consecutive runs, word boundaries, and compact paths.
 */
export function fuzzyMatchPath(path: string, rawQuery: string): FuzzyMatchResult | null {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return { path, score: 0, indices: [] };
  }

  const normalized = path.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const baseStart = normalized.lastIndexOf("/") + 1;

  // Prefer matching strictly inside basename first if all query chars appear there
  const matchFrom = (startOffset: number): number[] | null => {
    const indices: number[] = [];
    let qi = 0;
    for (let i = startOffset; i < lower.length && qi < query.length; i++) {
      if (lower[i] === query[qi]) {
        indices.push(i);
        qi++;
      }
    }
    return qi === query.length ? indices : null;
  };

  const baseIndices = matchFrom(baseStart);
  const indices = baseIndices ?? matchFrom(0);
  if (!indices) return null;

  let score = baseIndices ? 60 : 10;
  let consecutive = 0;

  for (let k = 0; k < indices.length; k++) {
    const idx = indices[k];
    const prevIdx = k > 0 ? indices[k - 1] : -2;
    if (idx === prevIdx + 1) {
      consecutive++;
      score += 14 + Math.min(consecutive * 4, 24);
    } else {
      consecutive = 0;
      if (k > 0) {
        score -= Math.min(idx - prevIdx - 1, 12);
      }
    }

    if (idx >= baseStart) {
      score += 12;
      if (idx === baseStart) score += 26;
    }

    if (isWordBoundary(normalized, idx)) {
      score += 16;
    }
  }

  const baseLower = lower.slice(baseStart);
  if (baseLower === query) score += 120;
  else if (baseLower.startsWith(query)) score += 64;

  // Prefer shorter paths when match quality ties
  score -= normalized.length * 0.25;

  return { path: normalized, score, indices };
}

function renderHighlightedSegment(text: string, offset: number, matchedSet: ReadonlySet<number>): JSX.Element[] {
  const nodes: JSX.Element[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const isHit = matchedSet.has(offset + cursor);
    let end = cursor + 1;
    while (end < text.length && matchedSet.has(offset + end) === isHit) {
      end++;
    }
    const chunk = text.slice(cursor, end);
    if (isHit) {
      nodes.push(<mark class="qo-highlight">{chunk}</mark>);
    } else {
      nodes.push(<span>{chunk}</span>);
    }
    cursor = end;
  }
  return nodes;
}

export function QuickOpenModal(props: QuickOpenModalProps): JSX.Element {
  const [query, setQuery] = createSignal("");
  const [fetchedFiles, setFetchedFiles] = createSignal<string[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal("");
  const [activeIndex, setActiveIndex] = createSignal(0);

  let inputRef: HTMLInputElement | undefined;
  let listRef: HTMLDivElement | undefined;
  let loadedScope = "";
  let requestSeq = 0;

  const allFiles = createMemo<readonly string[]>(() => props.files ?? fetchedFiles());

  async function loadFiles(force = false) {
    if (props.files) return;
    if (!props.host || !props.project) {
      setFetchedFiles([]);
      return;
    }
    const scope = `${props.host}::${props.project}`;
    if (!force && loadedScope === scope && fetchedFiles().length > 0) {
      return;
    }
    const token = ++requestSeq;
    setLoading(true);
    setError("");
    try {
      const files = await invoke<string[]>("list_all_files", {
        host: props.host,
        project: props.project,
        limit: props.limit ?? 2000,
      });
      if (token !== requestSeq) return;
      loadedScope = scope;
      setFetchedFiles(Array.isArray(files) ? files : []);
    } catch (err) {
      if (token !== requestSeq) return;
      setError(zh.loadFiles(String(err)));
    } finally {
      if (token === requestSeq) setLoading(false);
    }
  }

  // Load & focus when opened
  createEffect(() => {
    if (!props.open) return;
    setQuery("");
    setActiveIndex(0);
    void loadFiles(false);
    requestAnimationFrame(() => {
      inputRef?.focus();
      inputRef?.select();
    });
  });

  // Reset cache when project scope changes
  createEffect(() => {
    const scope = `${props.host}::${props.project}`;
    if (loadedScope && loadedScope !== scope) {
      loadedScope = "";
      setFetchedFiles([]);
    }
  });

  // Global Escape listener while open
  createEffect(() => {
    if (!props.open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, true));
  });

  const results = createMemo<FuzzyMatchResult[]>(() => {
    const q = query().trim();
    const files = allFiles();
    const recents = props.recentFiles ?? [];

    if (!q) {
      const seen = new Set<string>();
      const out: FuzzyMatchResult[] = [];
      for (const recent of recents) {
        const norm = recent.replace(/\\/g, "/");
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        out.push({ path: norm, score: 1000, indices: [], recent: true });
        if (out.length >= MAX_RENDERED_RESULTS) return out;
      }
      for (const file of files) {
        const norm = file.replace(/\\/g, "/");
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        out.push({ path: norm, score: 0, indices: [] });
        if (out.length >= MAX_RENDERED_RESULTS) break;
      }
      return out;
    }

    const recentSet = new Set(recents.map((item) => item.replace(/\\/g, "/")));
    const matches: FuzzyMatchResult[] = [];
    for (const file of files) {
      const hit = fuzzyMatchPath(file, q);
      if (hit) {
        if (recentSet.has(hit.path)) {
          hit.score += 18;
          hit.recent = true;
        }
        matches.push(hit);
      }
    }
    matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return matches.slice(0, MAX_RENDERED_RESULTS);
  });

  // Keep activeIndex in bounds whenever results change
  createEffect(() => {
    const len = results().length;
    if (len === 0) {
      setActiveIndex(0);
    } else if (activeIndex() >= len) {
      setActiveIndex(0);
    }
  });

  function scrollActiveIntoView(index: number) {
    requestAnimationFrame(() => {
      const el = listRef?.querySelector<HTMLElement>(`[data-qo-index="${index}"]`);
      el?.scrollIntoView({ block: "nearest" });
    });
  }

  function moveSelection(delta: number) {
    const len = results().length;
    if (len === 0) return;
    const next = (activeIndex() + delta + len) % len;
    setActiveIndex(next);
    scrollActiveIntoView(next);
  }

  function selectAt(index: number) {
    const item = results()[index];
    if (!item) return;
    props.onSelectFile(item.path);
    props.onClose();
  }

  function onInputKeyDown(event: KeyboardEvent) {
    if (event.key === "ArrowDown" || (event.ctrlKey && event.key.toLowerCase() === "n")) {
      event.preventDefault();
      moveSelection(1);
      return;
    }
    if (event.key === "ArrowUp" || (event.ctrlKey && event.key.toLowerCase() === "p")) {
      event.preventDefault();
      moveSelection(-1);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
      scrollActiveIntoView(0);
      return;
    }
    if (event.key === "End") {
      const len = results().length;
      if (len > 0) {
        event.preventDefault();
        setActiveIndex(len - 1);
        scrollActiveIntoView(len - 1);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      selectAt(activeIndex());
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      props.onClose();
    }
  }

  return (
    <Show when={props.open}>
      <div
        class="qo-backdrop"
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) props.onClose();
        }}
      >
        <div
          class="qo-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={zh.ariaLabel}
        >
          <div class="qo-input-row">
            <Search size={15} class="qo-search-icon" />
            <input
              ref={inputRef}
              type="text"
              class="qo-input"
              placeholder={zh.placeholder}
              aria-label={zh.ariaLabel2}
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                setActiveIndex(0);
              }}
              onKeyDown={onInputKeyDown}
            />
            <Show when={query()}>
              <button
                type="button"
                class="qo-icon-btn"
                title={commonText.clearInput}
                aria-label={commonText.clearInput}
                onClick={() => {
                  setQuery("");
                  setActiveIndex(0);
                  inputRef?.focus();
                }}
              >
                <X size={14} />
              </button>
            </Show>
            <Show when={!props.files}>
              <button
                type="button"
                class="qo-icon-btn"
                title={zh.title2}
                aria-label={zh.title2}
                disabled={loading()}
                onClick={() => void loadFiles(true)}
              >
                <RefreshCw size={14} classList={{ spin: loading() }} />
              </button>
            </Show>
          </div>

          <Show when={error()}>
            <div class="qo-error" role="alert">
              <span>{error()}</span>
              <button type="button" class="qo-retry-btn" onClick={() => void loadFiles(true)}>
                {commonText.retry}
              </button>
            </div>
          </Show>

          <div class="qo-list" role="listbox" aria-label={zh.ariaLabel3} ref={listRef}>
            <Show
              when={!loading() || results().length > 0}
              fallback={<div class="qo-state">{zh.qoState}</div>}
            >
              <Show
                when={results().length > 0}
                fallback={
                  <div class="qo-state">
                    {query().trim() ? zh.qoState2 : zh.qoState3}
                  </div>
                }
              >
                <For each={results()}>
                  {(item, index) => {
                    const parts = splitPathParts(item.path);
                    const hitSet = new Set(item.indices);
                    return (
                      <button
                        type="button"
                        role="option"
                        data-qo-index={index()}
                        aria-selected={activeIndex() === index()}
                        class="qo-item"
                        classList={{ active: activeIndex() === index() }}
                        onMouseEnter={() => setActiveIndex(index())}
                        onClick={() => selectAt(index())}
                      >
                        <FileTypeIcon name={parts.base} size={16} />
                        <div class="qo-item-body">
                          <span class="qo-item-name">
                            {renderHighlightedSegment(parts.base, parts.baseOffset, hitSet)}
                          </span>
                          <Show when={parts.dir}>
                            <span class="qo-item-dir">
                              {renderHighlightedSegment(parts.dir, 0, hitSet)}
                            </span>
                          </Show>
                        </div>
                        <Show when={item.recent && !query().trim()}>
                          <span class="qo-recent-tag">{zh.qoRecentTag}</span>
                        </Show>
                      </button>
                    );
                  }}
                </For>
              </Show>
            </Show>
          </div>

          <footer class="qo-footer">
            <div class="qo-hints">
              <span class="qo-hint">
                <kbd>↑</kbd>
                <kbd>↓</kbd>{zh.qoHint}
              </span>
              <span class="qo-hint">
                <kbd>Enter</kbd>{zh.qoHint2}
              </span>
              <span class="qo-hint">
                <kbd>Esc</kbd>{zh.qoHint3}
              </span>
            </div>
            <span class="qo-count">
              {allFiles().length > 0 ? zh.qoCount(allFiles().length) : ""}
            </span>
          </footer>
        </div>
      </div>
    </Show>
  );
}
