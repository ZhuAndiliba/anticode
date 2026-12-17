import { Check, ChevronDown } from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import { restoreOverlayFocus } from "../lib/overlayFocus";
import { Portal } from "solid-js/web";
import "./CustomSelect.css";
import { customSelectText as zh } from "../locales/zh-CN";

export type SelectOption = {
  value: string;
  label: string;
  description?: string;
  badge?: string;
};

type MenuPosition = {
  left: number;
  top?: number;
  bottom?: number;
  minWidth: number;
  maxWidth: number;
  maxHeight: number;
  direction: "up" | "down";
};

const VIEWPORT_PAD = 8;
const MENU_GAP = 5;
const MAX_MENU_HEIGHT = 280;

export function CustomSelect(props: {
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  placement?: "up" | "down";
  compact?: boolean;
  class?: string;
  leadingIcon?: JSX.Element;
}): JSX.Element {
  const listboxId = `ag-select-list-${createUniqueId()}`;
  const [open, setOpen] = createSignal(false);
  const [activeIndex, setActiveIndex] = createSignal(-1);
  const [menuPos, setMenuPos] = createSignal<MenuPosition | null>(null);
  const [portalTarget, setPortalTarget] = createSignal<HTMLElement | null>(null);

  let rootRef: HTMLDivElement | undefined;
  let triggerRef: HTMLButtonElement | undefined;
  let menuRef: HTMLDivElement | undefined;

  const selectedIndex = createMemo(() =>
    props.options.findIndex((opt) => opt.value === props.value),
  );

  const selectedOption = createMemo(() => {
    const idx = selectedIndex();
    return idx >= 0 ? props.options[idx] : undefined;
  });

  function updateMenuPosition(): boolean {
    if (!triggerRef || typeof window === "undefined") return false;
    const rect = triggerRef.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      return false;
    }

    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_PAD - MENU_GAP;
    const spaceAbove = rect.top - VIEWPORT_PAD - MENU_GAP;
    const preferred = props.placement ?? "down";

    let direction: "up" | "down" = preferred;
    if (preferred === "down" && spaceBelow < 160 && spaceAbove > spaceBelow) {
      direction = "up";
    } else if (preferred === "up" && spaceAbove < 160 && spaceBelow > spaceAbove) {
      direction = "down";
    }

    const availableHeight = direction === "up" ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(110, Math.min(MAX_MENU_HEIGHT, Math.floor(availableHeight)));
    const maxWidth = Math.max(160, Math.min(360, window.innerWidth - VIEWPORT_PAD * 2));
    const minWidth = Math.min(
      maxWidth,
      Math.max(Math.ceil(rect.width), props.compact ? 196 : 220),
    );
    const left = Math.max(
      VIEWPORT_PAD,
      Math.min(Math.round(rect.left), Math.round(window.innerWidth - VIEWPORT_PAD - minWidth)),
    );

    setMenuPos({
      left,
      top: direction === "down" ? Math.round(rect.bottom + MENU_GAP) : undefined,
      bottom: direction === "up" ? Math.round(window.innerHeight - rect.top + MENU_GAP) : undefined,
      minWidth,
      maxWidth,
      maxHeight,
      direction,
    });
    return true;
  }

  function scrollActiveOptionIntoView(index: number): void {
    if (!menuRef || index < 0) return;
    const el = menuRef.querySelector<HTMLElement>(`[data-option-index="${index}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }

  function openMenu(initialIndex?: number): void {
    if (props.disabled) return;
    const dialogHost = triggerRef?.closest("dialog");
    setPortalTarget(dialogHost instanceof HTMLElement ? dialogHost : document.body);
    if (!updateMenuPosition()) return;

    const fallbackIndex =
      selectedIndex() >= 0 ? selectedIndex() : props.options.length > 0 ? 0 : -1;
    const targetIndex = initialIndex !== undefined ? initialIndex : fallbackIndex;
    setActiveIndex(targetIndex);
    setOpen(true);

    requestAnimationFrame(() => {
      updateMenuPosition();
      scrollActiveOptionIntoView(targetIndex);
    });
  }

  function closeMenu(restoreFocus = false): void {
    if (!open()) return;
    setOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) {
      restoreOverlayFocus(triggerRef);
    }
  }

  function commitIndex(index: number): void {
    const opt = props.options[index];
    if (!opt) return;
    if (opt.value !== props.value) {
      props.onChange(opt.value);
    }
    closeMenu(true);
  }

  // Close automatically if component becomes disabled
  createEffect(() => {
    if (props.disabled && open()) {
      closeMenu(false);
    }
  });

  // Clamp activeIndex if options array shrinks while open
  createEffect(() => {
    const len = props.options.length;
    const idx = activeIndex();
    if (open() && idx >= len) {
      setActiveIndex(len > 0 ? len - 1 : -1);
    }
  });

  // Global outside-click, Escape, resize & scroll synchronization while open
  createEffect(() => {
    if (!open() || typeof window === "undefined") return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (rootRef?.contains(target) || menuRef?.contains(target)) return;
      closeMenu(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };

    let rafId = 0;
    const scheduleReposition = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!updateMenuPosition()) {
          closeMenu(false);
        }
      });
    };

    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && menuRef?.contains(target)) return;
      scheduleReposition();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", scheduleReposition);
    window.addEventListener("scroll", handleScroll, true);

    onCleanup(() => {
      if (rafId) cancelAnimationFrame(rafId);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", scheduleReposition);
      window.removeEventListener("scroll", handleScroll, true);
    });
  });

  function moveHighlight(delta: 1 | -1): void {
    const len = props.options.length;
    if (len === 0) return;
    const current = activeIndex();
    const next =
      current < 0 ? (delta > 0 ? 0 : len - 1) : (current + delta + len) % len;
    setActiveIndex(next);
    scrollActiveOptionIntoView(next);
  }

  function handleTriggerKeyDown(event: KeyboardEvent): void {
    if (props.disabled) return;

    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        if (!open()) {
          openMenu(selectedIndex() >= 0 ? selectedIndex() : 0);
        } else {
          moveHighlight(1);
        }
        break;
      }
      case "ArrowUp": {
        event.preventDefault();
        if (!open()) {
          openMenu(
            selectedIndex() >= 0 ? selectedIndex() : Math.max(0, props.options.length - 1),
          );
        } else {
          moveHighlight(-1);
        }
        break;
      }
      case "Home": {
        if (open() && props.options.length > 0) {
          event.preventDefault();
          setActiveIndex(0);
          scrollActiveOptionIntoView(0);
        }
        break;
      }
      case "End": {
        if (open() && props.options.length > 0) {
          event.preventDefault();
          const last = props.options.length - 1;
          setActiveIndex(last);
          scrollActiveOptionIntoView(last);
        }
        break;
      }
      case "Enter":
      case " ": {
        event.preventDefault();
        if (!open()) {
          openMenu();
        } else {
          const idx = activeIndex();
          if (idx >= 0 && idx < props.options.length) {
            commitIndex(idx);
          } else {
            closeMenu(true);
          }
        }
        break;
      }
      case "Escape": {
        if (open()) {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
        }
        break;
      }
      case "Tab": {
        if (open()) {
          closeMenu(false);
        }
        break;
      }
    }
  }

  const activeDescendantId = () => {
    const idx = activeIndex();
    return open() && idx >= 0 ? `${listboxId}-opt-${idx}` : undefined;
  };

  return (
    <div
      ref={rootRef}
      class={props.class ? `ag-select ${props.class}` : "ag-select"}
      classList={{
        "is-open": open(),
        "is-compact": Boolean(props.compact),
        "is-disabled": Boolean(props.disabled),
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        class="ag-select-trigger"
        disabled={props.disabled}
        aria-label={props.ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open()}
        aria-controls={open() ? listboxId : undefined}
        aria-activedescendant={activeDescendantId()}
        onClick={() => {
          if (open()) {
            closeMenu(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <Show when={props.leadingIcon}>
          <span class="ag-select-leading" aria-hidden="true">
            {props.leadingIcon}
          </span>
        </Show>

        <span
          class="ag-select-value"
          classList={{ "is-placeholder": !selectedOption() }}
        >
          {selectedOption()?.label ?? props.placeholder ?? zh.agSelectValue}
        </span>

        <Show when={selectedOption()?.badge}>
          {(badge) => <span class="ag-select-trigger-badge">{badge()}</span>}
        </Show>

        <ChevronDown class="ag-select-chevron" size={13} aria-hidden="true" />
      </button>

      <Show when={open() && menuPos()}>
        {(pos) => (
          <Portal mount={portalTarget() ?? document.body}>
            <div
              ref={menuRef}
              id={listboxId}
              role="listbox"
              aria-label={props.ariaLabel}
              class="ag-select-popover"
              classList={{
                "is-up": pos().direction === "up",
                "is-down": pos().direction === "down",
                "is-compact": Boolean(props.compact),
              }}
              style={{
                left: `${pos().left}px`,
                top: pos().top !== undefined ? `${pos().top}px` : undefined,
                bottom: pos().bottom !== undefined ? `${pos().bottom}px` : undefined,
                "min-width": `${pos().minWidth}px`,
                "max-width": `${pos().maxWidth}px`,
                "max-height": `${pos().maxHeight}px`,
              }}
            >
              <Show
                when={props.options.length > 0}
                fallback={<div class="ag-select-empty">{zh.agSelectEmpty}</div>}
              >
                <For each={props.options}>
                  {(option, index) => {
                    const isSelected = () => option.value === props.value;
                    const isHighlighted = () => activeIndex() === index();
                    return (
                      <div
                        id={`${listboxId}-opt-${index()}`}
                        role="option"
                        aria-selected={isSelected()}
                        data-option-index={index()}
                        class="ag-select-option"
                        classList={{
                          "is-selected": isSelected(),
                          "is-highlighted": isHighlighted(),
                        }}
                        onMouseEnter={() => setActiveIndex(index())}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => commitIndex(index())}
                      >
                        <div class="ag-select-option-main">
                          <div class="ag-select-option-row">
                            <span class="ag-select-option-label">{option.label}</span>
                            <Show when={option.badge}>
                              {(badge) => (
                                <span class="ag-select-option-badge">{badge()}</span>
                              )}
                            </Show>
                          </div>
                          <Show when={option.description}>
                            {(desc) => (
                              <span class="ag-select-option-desc">{desc()}</span>
                            )}
                          </Show>
                        </div>
                        <span class="ag-select-check" aria-hidden="true">
                          <Show when={isSelected()}>
                            <Check size={13} />
                          </Show>
                        </span>
                      </div>
                    );
                  }}
                </For>
              </Show>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
}
