import { Folder, RefreshCw, Search, X } from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { FileTypeIcon } from "./FileTypeIcon";
import { isCompositionKey } from "../lib/composerKeyboard";
import { parseFileLocation } from "../lib/paths";
import { restoreOverlayFocus } from "../lib/overlayFocus";
import { createFileCandidateLookup, type FileCandidateScope, type FileCandidateService } from "../lib/fileCandidates";
import "./QuickOpenModal.css";
import { commonText, quickOpenModalText as zh } from "../locales/zh-CN";

export type QuickOpenModalProps = {
  open: boolean;
  scope?: FileCandidateScope;
  fileCandidates: FileCandidateService;
  recentFiles?: readonly string[];
  onSelectFile: (location: ReturnType<typeof parseFileLocation> & { rootPath?: string }) => void;
  onClose: () => void;
};

type QuickOpenResult = {
  path: string;
  indices: number[];
  recent?: boolean;
  directory?: boolean;
  rootPath?: string;
  rootLabel?: string;
  relativePath?: string;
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

function matchIndices(path: string, rawQuery: string): number[] {
  const query = rawQuery.trim().replace(/\\/g, "/").toLowerCase();
  const lower = path.toLowerCase();
  const baseStart = path.lastIndexOf("/") + 1;
  const parent = lower.slice(0, baseStart);
  const term = parent && query.startsWith(parent) ? query.slice(parent.length) : query;
  if (!term) return [];
  function matchFrom(start: number) {
    const indices: number[] = [];
    for (let i = start; i < lower.length && indices.length < term.length; i++) {
      if (lower[i] === term[indices.length]) indices.push(i);
    }
    return indices.length === term.length ? indices : undefined;
  }
  return matchFrom(baseStart) ?? matchFrom(0) ?? [];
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
  const [activeIndex, setActiveIndex] = createSignal(0);
  const location = createMemo(() => parseFileLocation(query()));
  const lookup = createFileCandidateLookup(
    () => props.fileCandidates,
    () => props.open && props.scope ? { ...props.scope, query: location().path } : undefined,
  );

  let inputRef: HTMLInputElement | undefined;
  let listRef: HTMLDivElement | undefined;
  function refreshFiles() {
    if (props.scope) props.fileCandidates.invalidate(props.scope);
    inputRef?.focus();
  }

  createEffect(() => {
    if (!props.open) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery("");
    setActiveIndex(0);
    const frame = requestAnimationFrame(() => {
      inputRef?.focus();
      inputRef?.select();
    });
    onCleanup(() => {
      cancelAnimationFrame(frame);
      queueMicrotask(() => {
        if (!props.open && document.activeElement === document.body) restoreOverlayFocus(trigger);
      });
    });
  });

  // Global Escape listener while open
  createEffect(() => {
    if (!props.open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isCompositionKey(event)) {
        event.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, true));
  });

  const results = createMemo<QuickOpenResult[]>(() => {
    const q = location().path;
    const out: QuickOpenResult[] = [];
    const seen = new Set<string>();
    if (!q) {
      for (const recent of props.recentFiles ?? []) {
        const norm = recent.replace(/\\/g, "/");
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        out.push({ path: norm, indices: [], recent: true });
        if (out.length >= MAX_RENDERED_RESULTS) return out;
      }
    }
    for (const item of lookup().items) {
      if (seen.has(item.path)) continue;
      out.push({ ...item, indices: matchIndices(item.path, q) });
      if (out.length >= MAX_RENDERED_RESULTS) break;
    }
    return out;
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
    if (!item || (!item.recent && lookup().retained)) return;
    if (item.directory) {
      setQuery(`${item.path}/`);
      setActiveIndex(0);
      inputRef?.focus();
      requestAnimationFrame(() => {
        if (inputRef && query() === `${item.path}/`) inputRef.setSelectionRange(query().length, query().length);
      });
      return;
    }
    props.onSelectFile({
      ...location(),
      path: item.relativePath || item.path,
      rootPath: item.rootPath,
    });
    props.onClose();
  }

  function onInputKeyDown(event: KeyboardEvent) {
    if (isCompositionKey(event)) return;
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
      <Portal>
        <div
          class="qo-backdrop"
          data-ag-overlay="fullscreen"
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
            <Show when={props.scope}>
              <button
                type="button"
                class="qo-icon-btn"
                title={zh.title2}
                aria-label={zh.title2}
                onClick={refreshFiles}
              >
                <RefreshCw size={14} classList={{ spin: lookup().loading }} />
              </button>
            </Show>
          </div>

          <Show when={lookup().error}>
            <div class="qo-error" role="alert">
              <span>{zh.loadFiles(lookup().error)}</span>
              <button type="button" class="qo-retry-btn" onClick={refreshFiles}>
                {commonText.retry}
              </button>
            </div>
          </Show>

          <div class="qo-list" role="listbox" aria-label={zh.ariaLabel3} ref={listRef}>
            <Show
              when={!lookup().loading || results().length > 0}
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
                        <Show when={item.directory} fallback={<FileTypeIcon name={parts.base} size={16} />}>
                          <Folder size={16} />
                        </Show>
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
              {results().length > 0 ? zh.qoCount(results().length) : ""}
            </span>
          </footer>
        </div>
        </div>
      </Portal>
    </Show>
  );
}
