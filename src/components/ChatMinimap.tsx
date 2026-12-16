import { For, Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import "./ChatMinimap.css";
import { commonText, chatMinimapText as zh } from "../locales/zh-CN";

export type MinimapItem = {
  index: number;
  role: "you" | "assistant" | "error";
  text: string;
};

type HoverPreview = {
  item: MinimapItem;
  turnOrder: number;
  hasCode: boolean;
  top: number;
  right: number;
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

export function ChatMinimap(props: {
  items: readonly MinimapItem[];
  scrollContainer: () => HTMLDivElement | undefined;
  onJump: (index: number) => void;
}): JSX.Element {
  const [activeIndex, setActiveIndex] = createSignal<number>(-1);
  const [hoverPreview, setHoverPreview] = createSignal<HoverPreview | null>(null);

  // Sync active message index with scroll position of scrollContainer
  createEffect(() => {
    const items = props.items;
    if (items.length < 3) {
      setActiveIndex(-1);
      setHoverPreview(null);
      return;
    }

    const container = props.scrollContainer();
    if (!container) {
      setActiveIndex(items[items.length - 1]?.index ?? -1);
      return;
    }

    let rafId: number | null = null;

    const computeActive = () => {
      rafId = null;
      const currentItems = props.items;
      if (currentItems.length === 0) {
        setActiveIndex(-1);
        return;
      }

      const maxScroll = container.scrollHeight - container.clientHeight;
      if (maxScroll <= 4) {
        setActiveIndex(currentItems[currentItems.length - 1].index);
        return;
      }

      // Snap cleanly at top and bottom boundaries
      if (container.scrollTop <= 12) {
        setActiveIndex(currentItems[0].index);
        return;
      }
      if (maxScroll - container.scrollTop <= 16) {
        setActiveIndex(currentItems[currentItems.length - 1].index);
        return;
      }

      // Prefer exact DOM measurement via [data-msg-index]
      const nodes = container.querySelectorAll<HTMLElement>("[data-msg-index]");
      if (nodes.length > 0) {
        const containerRect = container.getBoundingClientRect();
        const focalY = containerRect.top + containerRect.height * 0.35;
        let bestIdx = currentItems[0].index;
        let bestDist = Number.POSITIVE_INFINITY;

        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const rawIdx = Number(el.dataset.msgIndex);
          if (Number.isNaN(rawIdx)) continue;
          const rect = el.getBoundingClientRect();
          // Distance from focalY to element's vertical interval [rect.top, rect.bottom]
          let dist = 0;
          if (focalY < rect.top) dist = rect.top - focalY;
          else if (focalY > rect.bottom) dist = focalY - rect.bottom;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = rawIdx;
          }
        }
        setActiveIndex(bestIdx);
        return;
      }

      // Graceful ratio fallback if data-msg-index is absent
      const ratio = Math.min(1, Math.max(0, container.scrollTop / maxScroll));
      const pos = Math.round(ratio * (currentItems.length - 1));
      setActiveIndex(currentItems[pos]?.index ?? currentItems[0].index);
    };

    const scheduleCompute = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(computeActive);
    };

    computeActive();
    container.addEventListener("scroll", scheduleCompute, { passive: true });
    window.addEventListener("resize", scheduleCompute, { passive: true });

    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleCompute);
      resizeObserver.observe(container);
    }

    onCleanup(() => {
      container.removeEventListener("scroll", scheduleCompute);
      window.removeEventListener("resize", scheduleCompute);
      resizeObserver?.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    });
  });

  function showPreview(item: MinimapItem, turnOrder: number, el: HTMLButtonElement) {
    const rect = el.getBoundingClientRect();
    const centerY = rect.top + rect.height / 2;
    const clampedTop = Math.min(Math.max(52, centerY), Math.max(52, window.innerHeight - 52));
    const rightOffset = Math.max(16, window.innerWidth - rect.left + 12);
    setHoverPreview({
      item,
      turnOrder,
      hasCode: hasFencedCode(item),
      top: clampedTop,
      right: rightOffset,
    });
  }

  function clearPreview() {
    setHoverPreview(null);
  }

  return (
    <Show when={props.items.length >= 3}>
      <nav class="chat-minimap" aria-label={zh.ariaLabel}>
        <div class="chat-minimap-rail" onMouseLeave={clearPreview}>
          <For each={props.items}>
            {(item, idx) => {
              const isActive = () => activeIndex() === item.index;
              const withCode = () => hasFencedCode(item);
              const label = () => `${roleLabel(item.role)} #${idx() + 1}: ${formatSnippet(item.text)}`;
              return (
                <button
                  type="button"
                  class="minimap-item"
                  classList={{
                    "role-you": item.role === "you",
                    "role-assistant": item.role === "assistant",
                    "role-error": item.role === "error",
                    "has-code": withCode(),
                    active: isActive(),
                  }}
                  aria-label={label()}
                  aria-current={isActive() ? "location" : undefined}
                  onMouseEnter={(e) => showPreview(item, idx() + 1, e.currentTarget)}
                  onFocus={(e) => showPreview(item, idx() + 1, e.currentTarget)}
                  onBlur={clearPreview}
                  onClick={() => props.onJump(item.index)}
                >
                  <Show when={withCode()}>
                    <span class="minimap-code-dot" aria-hidden="true" />
                  </Show>
                  <span
                    class="minimap-bar"
                    style={{ width: `${barWidthPx(item)}px` }}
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
                      "role-you": preview().item.role === "you",
                      "role-assistant": preview().item.role === "assistant",
                      "role-error": preview().item.role === "error",
                    }}
                  >
                    {roleLabel(preview().item.role)}
                  </span>
                  <span class="chat-minimap-turn">#{preview().turnOrder}</span>
                  <Show when={preview().hasCode}>
                    <span class="chat-minimap-code-tag">{zh.chatMinimapCodeTag}</span>
                  </Show>
                </div>
                <p class="chat-minimap-snippet">{formatSnippet(preview().item.text)}</p>
              </div>
            </Portal>
          )}
        </Show>
      </nav>
    </Show>
  );
}
