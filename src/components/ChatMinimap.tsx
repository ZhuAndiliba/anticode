import { For, Show, createEffect, createMemo, createSelector, createSignal, on, onCleanup, untrack, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import "./ChatMinimap.css";
import { commonText, chatMinimapText as zh } from "../locales/zh-CN";
import { closestVerticalItem } from "../lib/closestVerticalItem";
import type { MinimapModelEntry } from "../lib/virtualFeed";

export type MinimapItem = {
  index: number;
  role: "you" | "assistant" | "error";
  text: string;
};

type ResolvedMinimapEntry = {
  index: number;
  role: "you" | "assistant" | "error";
  snippet: string;
  hasCode: boolean;
  barWidthPx: number;
};

type HoverPreview = {
  entry: ResolvedMinimapEntry;
  turnOrder: number;
  top: number;
  right: number;
};

export type ChatMinimapProps = {
  items?: readonly MinimapItem[];
  modelEntries?: readonly MinimapModelEntry[];
  getActiveIndex?: (scrollTop: number, viewportHeight: number) => number;
  scrollContainer: () => HTMLDivElement | undefined;
  onJump: (index: number) => void;
};

const FENCED_CODE_RE = /(?:^|\n) {0,3}(?:`{3,}|~{3,})/;

function hasFencedCode(item: MinimapItem): boolean {
  return item.role === "assistant" && FENCED_CODE_RE.test(item.text);
}

function roleLabel(role: MinimapItem["role"]): string {
  switch (role) {
    case "you":
      return zh.roleLabel;
    case "assistant":
      return zh.roleLabel2;
    case "error":
      return commonText.error;
  }
}

function formatSnippet(raw: string): string {
  // Strip fenced code markers and collapse whitespace for a crisp ~80-char preview
  const cleaned = raw
    .replace(/```[a-zA-Z0-9_+#.-]*\s*/g, " ")
    .replace(/```/g, " ")
    .replace(/[#>*_`~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return zh.formatSnippet;
  if (cleaned.length <= 80) return cleaned;
  return cleaned.slice(0, 80).trimEnd() + "…";
}

function barWidthPx(item: MinimapItem): number {
  if (item.role === "you") return 14;
  if (item.role === "error") return 15;
  const len = item.text.trim().length;
  if (len < 80) return 10;
  if (len < 280) return 14;
  if (len < 700) return 18;
  return 22;
}

export function ChatMinimap(props: ChatMinimapProps): JSX.Element {
  const [activeIndex, setActiveIndex] = createSignal<number>(-1);
  const isActiveIndex = createSelector(activeIndex);
  const [hoverPreview, setHoverPreview] = createSignal<HoverPreview | null>(null);
  let triggerRecompute: (() => void) | undefined;

  const displayEntries = createMemo<readonly ResolvedMinimapEntry[]>((prev) => {
    const models = props.modelEntries;
    if (models !== undefined) {
      const next: ResolvedMinimapEntry[] = new Array(models.length);
      let changed = models.length !== prev.length;
      for (let i = 0; i < models.length; i += 1) {
        const m = models[i];
        const snippet = m.snippet || zh.formatSnippet;
        const old = prev[i];
        if (
          old &&
          old.index === m.index &&
          old.role === m.role &&
          old.snippet === snippet &&
          old.hasCode === m.hasCode &&
          old.barWidthPx === m.barWidthPx
        ) {
          next[i] = old;
        } else {
          next[i] = {
            index: m.index,
            role: m.role,
            snippet,
            hasCode: m.hasCode,
            barWidthPx: m.barWidthPx,
          };
          changed = true;
        }
      }
      return changed ? next : prev;
    }

    const items = props.items ?? [];
    const next: ResolvedMinimapEntry[] = new Array(items.length);
    let changed = items.length !== prev.length;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const snippet = formatSnippet(item.text);
      const hasCode = hasFencedCode(item);
      const width = barWidthPx(item);
      const old = prev[i];
      if (
        old &&
        old.index === item.index &&
        old.role === item.role &&
        old.snippet === snippet &&
        old.hasCode === hasCode &&
        old.barWidthPx === width
      ) {
        next[i] = old;
      } else {
        next[i] = {
          index: item.index,
          role: item.role,
          snippet,
          hasCode,
          barWidthPx: width,
        };
        changed = true;
      }
    }
    return changed ? next : prev;
  }, []);

  const hasMinimap = createMemo(() => displayEntries().length >= 3);

  // Sync active message index with scroll position of scrollContainer
  createEffect(() => {
    if (!hasMinimap()) {
      setActiveIndex(-1);
      setHoverPreview(null);
      return;
    }

    const container = props.scrollContainer();
    if (!container) {
      setActiveIndex(untrack(() => displayEntries().at(-1)?.index ?? -1));
      return;
    }

    let rafId: number | null = null;

    const computeActive = () => {
      rafId = null;
      const currentEntries = displayEntries();
      if (currentEntries.length === 0) {
        setActiveIndex(-1);
        return;
      }

      const customGetActive = props.getActiveIndex;
      if (customGetActive) {
        const resolved = customGetActive(container.scrollTop, container.clientHeight);
        if (Number.isInteger(resolved) && resolved >= 0) {
          setActiveIndex(resolved);
          return;
        }
        setActiveIndex(currentEntries[currentEntries.length - 1].index);
        return;
      }

      const maxScroll = container.scrollHeight - container.clientHeight;
      if (maxScroll <= 4) {
        setActiveIndex(currentEntries[currentEntries.length - 1].index);
        return;
      }

      // Snap cleanly at top and bottom boundaries
      if (container.scrollTop <= 12) {
        setActiveIndex(currentEntries[0].index);
        return;
      }
      if (maxScroll - container.scrollTop <= 16) {
        setActiveIndex(currentEntries[currentEntries.length - 1].index);
        return;
      }

      // Prefer exact DOM measurement via [data-msg-index]
      const nodes = container.querySelectorAll<HTMLElement>("[data-msg-index]");
      if (nodes.length > 0) {
        const containerRect = container.getBoundingClientRect();
        const focalY = containerRect.top + containerRect.height * 0.35;
        const closest = closestVerticalItem(nodes.length, focalY, (i) => nodes[i].getBoundingClientRect());
        setActiveIndex(Number(nodes[closest].dataset.msgIndex));
        return;
      }

      // Graceful ratio fallback if data-msg-index is absent
      const ratio = Math.min(1, Math.max(0, container.scrollTop / maxScroll));
      const pos = Math.round(ratio * (currentEntries.length - 1));
      setActiveIndex(currentEntries[pos]?.index ?? currentEntries[0].index);
    };

    const scheduleCompute = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(computeActive);
    };

    triggerRecompute = scheduleCompute;
    scheduleCompute();
    container.addEventListener("scroll", scheduleCompute, { passive: true });
    window.addEventListener("resize", scheduleCompute, { passive: true });

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleCompute);
      resizeObserver.observe(container);
    }

    onCleanup(() => {
      if (triggerRecompute === scheduleCompute) triggerRecompute = undefined;
      container.removeEventListener("scroll", scheduleCompute);
      window.removeEventListener("resize", scheduleCompute);
      resizeObserver?.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    });
  });

  // Re-evaluate active marker when model entries or active-index resolver update
  createEffect(
    on(
      () => [props.modelEntries, props.items, props.getActiveIndex] as const,
      () => triggerRecompute?.(),
      { defer: true },
    ),
  );

  function showPreview(entry: ResolvedMinimapEntry, turnOrder: number, el: HTMLButtonElement) {
    const rect = el.getBoundingClientRect();
    const centerY = rect.top + rect.height / 2;
    const clampedTop = Math.min(Math.max(52, centerY), Math.max(52, window.innerHeight - 52));
    const rightOffset = Math.max(16, window.innerWidth - rect.left + 12);
    setHoverPreview({
      entry,
      turnOrder,
      top: clampedTop,
      right: rightOffset,
    });
  }

  function clearPreview() {
    setHoverPreview(null);
  }

  return (
    <Show when={hasMinimap()}>
      <nav class="chat-minimap" aria-label={zh.ariaLabel}>
        <div class="chat-minimap-rail" onMouseLeave={clearPreview}>
          <For each={displayEntries()}>
            {(entry, idx) => {
              const isActive = () => isActiveIndex(entry.index);
              const label = () => `${roleLabel(entry.role)} #${idx() + 1}: ${entry.snippet}`;
              return (
                <button
                  type="button"
                  class="minimap-item"
                  classList={{
                    "role-you": entry.role === "you",
                    "role-assistant": entry.role === "assistant",
                    "role-error": entry.role === "error",
                    "has-code": entry.hasCode,
                    active: isActive(),
                  }}
                  aria-label={label()}
                  aria-current={isActive() ? "location" : undefined}
                  onMouseEnter={(e) => showPreview(entry, idx() + 1, e.currentTarget)}
                  onFocus={(e) => showPreview(entry, idx() + 1, e.currentTarget)}
                  onBlur={clearPreview}
                  onClick={() => props.onJump(entry.index)}
                >
                  <Show when={entry.hasCode}>
                    <span class="minimap-code-dot" aria-hidden="true" />
                  </Show>
                  <span
                    class="minimap-bar"
                    style={{ width: `${entry.barWidthPx}px` }}
                    aria-hidden="true"
                  />
                </button>
              );
            }}
          </For>
        </div>

        <Show when={hoverPreview()}>
          {(preview) => (
            <Portal>
              <div
                class="chat-minimap-tooltip"
                role="tooltip"
                style={{
                  top: `${preview().top}px`,
                  right: `${preview().right}px`,
                }}
              >
                <div class="chat-minimap-tooltip-head">
                  <span
                    class="chat-minimap-role"
                    classList={{
                      "role-you": preview().entry.role === "you",
                      "role-assistant": preview().entry.role === "assistant",
                      "role-error": preview().entry.role === "error",
                    }}
                  >
                    {roleLabel(preview().entry.role)}
                  </span>
                  <span class="chat-minimap-turn">#{preview().turnOrder}</span>
                  <Show when={preview().entry.hasCode}>
                    <span class="chat-minimap-code-tag">{zh.chatMinimapCodeTag}</span>
                  </Show>
                </div>
                <p class="chat-minimap-snippet">{preview().entry.snippet}</p>
              </div>
            </Portal>
          )}
        </Show>
      </nav>
    </Show>
  );
}
