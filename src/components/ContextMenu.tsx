import { Check, ChevronRight } from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import "./ContextMenu.css";
import { contextMenuText as zh } from "../locales/zh-CN";
import { restoreOverlayFocus } from "../lib/overlayFocus";

export type ContextMenuDivider = {
  type: "divider";
  id?: string;
};

export type ContextMenuAction = {
  type?: "item";
  id: string;
  label: string;
  icon?: JSX.Element;
  shortcut?: string;
  tone?: "default" | "danger";
  disabled?: boolean;
  checked?: boolean;
  onSelect?: () => void;
  children?: readonly ContextMenuEntry[];
};

export type ContextMenuEntry = ContextMenuDivider | ContextMenuAction;

export type ContextMenuAnchor = {
  x: number;
  y: number;
  trigger?: HTMLElement;
};

export type ContextMenuProps = {
  open: boolean;
  anchor: ContextMenuAnchor | null;
  items: readonly ContextMenuEntry[];
  onClose: () => void;
  ariaLabel?: string;
  minWidth?: number;
};

type SubmenuState = {
  parentIndex: number;
  items: readonly ContextMenuEntry[];
  left: number;
  top: number;
};

const VIEWPORT_PAD = 8;
const SUBMENU_GAP = 4;
const DEFAULT_MIN_WIDTH = 196;

function isDivider(entry: ContextMenuEntry): entry is ContextMenuDivider {
  return entry.type === "divider";
}

function isActionEnabled(entry: ContextMenuEntry): entry is ContextMenuAction {
  return !isDivider(entry) && !entry.disabled;
}

function clampPosition(
  desiredX: number,
  desiredY: number,
  width: number,
  height: number,
): { left: number; top: number } {
  if (typeof window === "undefined") {
    return { left: desiredX, top: desiredY };
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let left = desiredX;
  if (left + width > vw - VIEWPORT_PAD) {
    left = desiredX - width;
  }
  left = Math.max(VIEWPORT_PAD, Math.min(left, vw - width - VIEWPORT_PAD));

  let top = desiredY;
  if (top + height > vh - VIEWPORT_PAD) {
    top = desiredY - height;
  }
  top = Math.max(VIEWPORT_PAD, Math.min(top, vh - height - VIEWPORT_PAD));

  return { left: Math.round(left), top: Math.round(top) };
}

function nextEnabledIndex(
  items: readonly ContextMenuEntry[],
  current: number,
  delta: 1 | -1,
): number {
  const total = items.length;
  if (total === 0) return -1;
  let idx = current;
  for (let step = 0; step < total; step += 1) {
    idx = (idx + delta + total) % total;
    if (isActionEnabled(items[idx])) {
      return idx;
    }
  }
  return -1;
}

function firstEnabledIndex(items: readonly ContextMenuEntry[]): number {
  for (let i = 0; i < items.length; i += 1) {
    if (isActionEnabled(items[i])) return i;
  }
  return -1;
}

function lastEnabledIndex(items: readonly ContextMenuEntry[]): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (isActionEnabled(items[i])) return i;
  }
  return -1;
}

export function ContextMenu(props: ContextMenuProps): JSX.Element {
  const [pos, setPos] = createSignal<{ left: number; top: number }>({ left: 0, top: 0 });
  const [positioned, setPositioned] = createSignal(false);
  const [activeIndex, setActiveIndex] = createSignal(-1);
  const [submenu, setSubmenu] = createSignal<SubmenuState | null>(null);
  const [subActiveIndex, setSubActiveIndex] = createSignal(-1);

  let rootMenuRef: HTMLDivElement | undefined;
  let subMenuRef: HTMLDivElement | undefined;
  let closeSubTimer: number | undefined;
  let trigger: HTMLElement | undefined;

  const isVisible = createMemo(() => props.open && props.anchor !== null && props.items.length > 0);

  function clearSubTimer(): void {
    if (closeSubTimer !== undefined) {
      window.clearTimeout(closeSubTimer);
      closeSubTimer = undefined;
    }
  }

  function closeSubmenu(): void {
    clearSubTimer();
    setSubmenu(null);
    setSubActiveIndex(-1);
  }

  function scheduleCloseSubmenu(): void {
    clearSubTimer();
    closeSubTimer = window.setTimeout(() => {
      closeSubTimer = undefined;
      setSubmenu(null);
      setSubActiveIndex(-1);
    }, 120);
  }

  function positionRootMenu(): void {
    const anchor = props.anchor;
    if (!anchor) return;
    if (!rootMenuRef) {
      setPos({ left: anchor.x, top: anchor.y });
      return;
    }
    const rect = rootMenuRef.getBoundingClientRect();
    const clamped = clampPosition(
      anchor.x,
      anchor.y,
      rect.width || (props.minWidth ?? DEFAULT_MIN_WIDTH),
      rect.height || 160,
    );
    setPos(clamped);
    setPositioned(true);
  }

  function openSubmenuForItem(index: number, item: ContextMenuAction, triggerEl: HTMLElement | null): void {
    clearSubTimer();
    if (!item.children || item.children.length === 0 || item.disabled) {
      closeSubmenu();
      return;
    }

    const triggerRect = triggerEl?.getBoundingClientRect();
    const rootRect = rootMenuRef?.getBoundingClientRect();
    const baseLeft = (rootRect?.right ?? pos().left + DEFAULT_MIN_WIDTH) + SUBMENU_GAP;
    const baseTop = (triggerRect?.top ?? pos().top) - 4;

    setSubmenu({
      parentIndex: index,
      items: item.children,
      left: Math.round(baseLeft),
      top: Math.round(baseTop),
    });
    setSubActiveIndex(-1);

    requestAnimationFrame(() => {
      if (!subMenuRef || !triggerRect || !rootRect) return;
      const subRect = subMenuRef.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      let left = rootRect.right + SUBMENU_GAP;
      if (left + subRect.width > vw - VIEWPORT_PAD) {
        left = rootRect.left - subRect.width - SUBMENU_GAP;
      }
      left = Math.max(VIEWPORT_PAD, Math.min(left, vw - subRect.width - VIEWPORT_PAD));

      let top = triggerRect.top - 4;
      if (top + subRect.height > vh - VIEWPORT_PAD) {
        top = vh - subRect.height - VIEWPORT_PAD;
      }
      top = Math.max(VIEWPORT_PAD, top);

      setSubmenu((prev) =>
        prev && prev.parentIndex === index
          ? { ...prev, left: Math.round(left), top: Math.round(top) }
          : prev,
      );
    });
  }

  function triggerAction(entry: ContextMenuAction, index: number, el: HTMLElement | null): void {
    if (entry.disabled) return;
    if (entry.children && entry.children.length > 0) {
      openSubmenuForItem(index, entry, el);
      setSubActiveIndex(firstEnabledIndex(entry.children));
      return;
    }
    props.onClose();
    restoreOverlayFocus(trigger);
    entry.onSelect?.();
  }

  function triggerSubAction(entry: ContextMenuAction): void {
    if (entry.disabled) return;
    props.onClose();
    restoreOverlayFocus(trigger);
    entry.onSelect?.();
  }

  createEffect(() => {
    if (!isVisible()) {
      setPositioned(false);
      setActiveIndex(-1);
      closeSubmenu();
      return;
    }

    const anchor = props.anchor;
    trigger = anchor?.trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined);
    if (anchor) {
      setPos({ left: anchor.x, top: anchor.y });
    }
    setActiveIndex(-1);
    closeSubmenu();

    const rafId = requestAnimationFrame(() => {
      positionRootMenu();
      rootMenuRef?.focus({ preventScroll: true });
    });

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (rootMenuRef?.contains(target) || subMenuRef?.contains(target)) {
        return;
      }
      props.onClose();
    };

    const handleContextMenu = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (rootMenuRef?.contains(target) || subMenuRef?.contains(target))) {
        event.preventDefault();
        return;
      }
      props.onClose();
    };

    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (submenu()) {
          closeSubmenu();
          rootMenuRef?.focus({ preventScroll: true });
        } else {
          props.onClose();
          restoreOverlayFocus(trigger);
        }
      }
    };

    const handleScrollOrResize = (event: Event) => {
      const target = event.target as Node | null;
      if (target && (rootMenuRef?.contains(target) || subMenuRef?.contains(target))) {
        return;
      }
      props.onClose();
    };

    const handleBlur = () => props.onClose();

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("contextmenu", handleContextMenu, true);
    window.addEventListener("keydown", handleWindowKeyDown, true);
    window.addEventListener("resize", handleScrollOrResize);
    window.addEventListener("scroll", handleScrollOrResize, true);
    window.addEventListener("blur", handleBlur);

    onCleanup(() => {
      cancelAnimationFrame(rafId);
      clearSubTimer();
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("contextmenu", handleContextMenu, true);
      window.removeEventListener("keydown", handleWindowKeyDown, true);
      window.removeEventListener("resize", handleScrollOrResize);
      window.removeEventListener("scroll", handleScrollOrResize, true);
      window.removeEventListener("blur", handleBlur);
    });
  });

  function handleMenuKeyDown(event: KeyboardEvent): void {
    if (event.key === "Tab") {
      props.onClose();
      restoreOverlayFocus(trigger);
      return;
    }
    const sub = submenu();
    if (sub && subActiveIndex() >= 0) {
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          setSubActiveIndex(nextEnabledIndex(sub.items, subActiveIndex(), 1));
          return;
        case "ArrowUp":
          event.preventDefault();
          setSubActiveIndex(nextEnabledIndex(sub.items, subActiveIndex(), -1));
          return;
        case "ArrowLeft":
          event.preventDefault();
          closeSubmenu();
          return;
        case "Home":
          event.preventDefault();
          setSubActiveIndex(firstEnabledIndex(sub.items));
          return;
        case "End":
          event.preventDefault();
          setSubActiveIndex(lastEnabledIndex(sub.items));
          return;
        case "Enter":
        case " ": {
          event.preventDefault();
          const target = sub.items[subActiveIndex()];
          if (target && isActionEnabled(target)) {
            triggerSubAction(target);
          }
          return;
        }
      }
    }

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActiveIndex((prev) =>
          prev < 0 ? firstEnabledIndex(props.items) : nextEnabledIndex(props.items, prev, 1),
        );
        break;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((prev) =>
          prev < 0 ? lastEnabledIndex(props.items) : nextEnabledIndex(props.items, prev, -1),
        );
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(firstEnabledIndex(props.items));
        break;
      case "End":
        event.preventDefault();
        setActiveIndex(lastEnabledIndex(props.items));
        break;
      case "ArrowRight": {
        const idx = activeIndex();
        const entry = idx >= 0 ? props.items[idx] : undefined;
        if (entry && isActionEnabled(entry) && entry.children && entry.children.length > 0) {
          event.preventDefault();
          const btn = rootMenuRef?.querySelector<HTMLElement>(`[data-menu-index="${idx}"]`) ?? null;
          openSubmenuForItem(idx, entry, btn);
          setSubActiveIndex(firstEnabledIndex(entry.children));
        }
        break;
      }
      case "Enter":
      case " ": {
        const idx = activeIndex();
        const entry = idx >= 0 ? props.items[idx] : undefined;
        if (entry && isActionEnabled(entry)) {
          event.preventDefault();
          const btn = rootMenuRef?.querySelector<HTMLElement>(`[data-menu-index="${idx}"]`) ?? null;
          triggerAction(entry, idx, btn);
        }
        break;
      }
    }
  }

  return (
    <Show when={isVisible()}>
      <Portal>
        <div
          ref={(el) => {
            rootMenuRef = el;
          }}
          class="ag-ctx-menu"
          classList={{ "is-ready": positioned() }}
          role="menu"
          aria-label={props.ariaLabel ?? zh.agCtxMenu}
          tabIndex={-1}
          style={{
            left: `${pos().left}px`,
            top: `${pos().top}px`,
            "min-width": `${props.minWidth ?? DEFAULT_MIN_WIDTH}px`,
          }}
          onKeyDown={handleMenuKeyDown}
          onContextMenu={(e) => e.preventDefault()}
        >
          <For each={props.items}>
            {(entry, index) => {
              if (isDivider(entry)) {
                return <div class="ag-ctx-divider" role="separator" />;
              }
              const hasChildren = () => Boolean(entry.children && entry.children.length > 0);
              const isHighlighted = () =>
                activeIndex() === index() || submenu()?.parentIndex === index();

              return (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  data-menu-index={index()}
                  disabled={entry.disabled}
                  aria-disabled={entry.disabled ? "true" : undefined}
                  aria-haspopup={hasChildren() ? "menu" : undefined}
                  aria-expanded={hasChildren() ? submenu()?.parentIndex === index() : undefined}
                  class="ag-ctx-item"
                  classList={{
                    "is-danger": entry.tone === "danger",
                    "is-highlighted": isHighlighted(),
                    "is-disabled": Boolean(entry.disabled),
                  }}
                  onMouseEnter={(e) => {
                    setActiveIndex(index());
                    if (hasChildren() && !entry.disabled) {
                      openSubmenuForItem(index(), entry, e.currentTarget);
                    } else if (submenu()) {
                      scheduleCloseSubmenu();
                    }
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    triggerAction(entry, index(), e.currentTarget);
                  }}
                >
                  <span class="ag-ctx-item-icon" aria-hidden="true">
                    <Show when={entry.checked} fallback={entry.icon}>
                      <Check size={13} />
                    </Show>
                  </span>
                  <span class="ag-ctx-item-label">{entry.label}</span>
                  <Show when={entry.shortcut && !hasChildren()}>
                    <span class="ag-ctx-item-shortcut">{entry.shortcut}</span>
                  </Show>
                  <Show when={hasChildren()}>
                    <ChevronRight size={13} class="ag-ctx-item-arrow" aria-hidden="true" />
                  </Show>
                </button>
              );
            }}
          </For>
        </div>

        <Show when={submenu()}>
          {(sub) => (
            <div
              ref={(el) => {
                subMenuRef = el;
              }}
              class="ag-ctx-menu ag-ctx-submenu is-ready"
              role="menu"
              aria-label={zh.ariaLabel}
              style={{
                left: `${sub().left}px`,
                top: `${sub().top}px`,
                "min-width": "184px",
              }}
              onMouseEnter={() => clearSubTimer()}
              onMouseLeave={() => scheduleCloseSubmenu()}
              onContextMenu={(e) => e.preventDefault()}
            >
              <For each={sub().items}>
                {(entry, subIndex) => {
                  if (isDivider(entry)) {
                    return <div class="ag-ctx-divider" role="separator" />;
                  }
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      disabled={entry.disabled}
                      aria-disabled={entry.disabled ? "true" : undefined}
                      class="ag-ctx-item"
                      classList={{
                        "is-danger": entry.tone === "danger",
                        "is-highlighted": subActiveIndex() === subIndex(),
                        "is-disabled": Boolean(entry.disabled),
                      }}
                      onMouseEnter={() => setSubActiveIndex(subIndex())}
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerSubAction(entry);
                      }}
                    >
                      <span class="ag-ctx-item-icon" aria-hidden="true">
                        <Show when={entry.checked} fallback={entry.icon}>
                          <Check size={13} />
                        </Show>
                      </span>
                      <span class="ag-ctx-item-label">{entry.label}</span>
                      <Show when={entry.shortcut}>
                        <span class="ag-ctx-item-shortcut">{entry.shortcut}</span>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          )}
        </Show>
      </Portal>
    </Show>
  );
}
