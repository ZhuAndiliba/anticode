import {
  Bell,
  CheckCheck,
  CheckCircle2,
  Folder,
  Loader2,
  ShieldAlert,
} from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import "./PriorityBell.css";
import { priorityBellText as zh } from "../locales/zh-CN";

export type PriorityItemStatus =
  | "awaitingApproval"
  | "running"
  | "finishedUnread"
  | "finishedRead";

export type PriorityNotificationItem = {
  cascadeId: string;
  hostAlias: string;
  hostLabel?: string;
  projectPath: string;
  projectName?: string;
  title: string;
  status: PriorityItemStatus;
  summary?: string;
  updatedAt?: string | null;
};

export type PriorityBellProps = {
  items: readonly PriorityNotificationItem[];
  onSelectItem: (item: PriorityNotificationItem) => void;
  onMarkAllRead?: () => void;
  onMarkItemRead?: (item: PriorityNotificationItem) => void;
  ariaLabel?: string;
};

type PopoverPos = {
  top: number;
  left: number;
  maxHeight: number;
};

const POPOVER_WIDTH = 344;
const VIEWPORT_PAD = 10;
const POPOVER_GAP = 8;
const UNTITLED_LABEL = zh.untitledLabel;

function pathBasename(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, "");
  if (!cleaned) return rawPath || "/";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : cleaned;
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return zh.formatRelativeTime;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return zh.formatRelativeTime2(diffMin);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return zh.formatRelativeTime3(diffHour);
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return zh.formatRelativeTime4;
  return zh.formatRelativeTime5(diffDay);
}

function statusRank(status: PriorityItemStatus): number {
  switch (status) {
    case "awaitingApproval":
      return 0;
    case "running":
      return 1;
    case "finishedUnread":
      return 2;
    case "finishedRead":
      return 3;
  }
}

function statusLabel(status: PriorityItemStatus): string {
  switch (status) {
    case "awaitingApproval":
      return zh.statusLabel;
    case "running":
      return zh.statusLabel2;
    case "finishedUnread":
      return zh.statusLabel3;
    case "finishedRead":
      return zh.statusLabel4;
  }
}

/**
 * Safely display a native desktop notification using the standard Notification API.
 * Returns true if the notification was shown, false if unsupported, denied, or blocked.
 */
export async function sendDesktopNotification(
  title: string,
  body: string,
  onClick?: () => void,
): Promise<boolean> {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return false;
  }

  try {
    let permission: NotificationPermission = Notification.permission;
    if (permission === "default" && typeof Notification.requestPermission === "function") {
      permission = await Notification.requestPermission();
    }
    if (permission !== "granted") {
      return false;
    }

    const notification = new Notification(title, {
      body,
      silent: false,
    });
    if (onClick) {
      notification.onclick = () => {
        try {
          window.focus();
        } catch {
          // Ignore focus restrictions.
        }
        onClick();
        notification.close();
      };
    }
    return true;
  } catch {
    return false;
  }
}

export function PriorityBell(props: PriorityBellProps): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [popoverPos, setPopoverPos] = createSignal<PopoverPos>({
    top: 48,
    left: 12,
    maxHeight: 420,
  });

  let triggerRef: HTMLButtonElement | undefined;
  let popoverRef: HTMLDivElement | undefined;

  const awaitingCount = createMemo(
    () => props.items.filter((item) => item.status === "awaitingApproval").length,
  );
  const runningCount = createMemo(
    () => props.items.filter((item) => item.status === "running").length,
  );
  const unreadCount = createMemo(
    () => props.items.filter((item) => item.status === "finishedUnread").length,
  );

  const attentionCount = createMemo(() => awaitingCount() + unreadCount());

  const badgeTone = createMemo<"approval" | "unread" | "running" | "idle">(() => {
    if (awaitingCount() > 0) return "approval";
    if (unreadCount() > 0) return "unread";
    if (runningCount() > 0) return "running";
    return "idle";
  });

  const sortedItems = createMemo(() => {
    return [...props.items].sort((a, b) => {
      const rankDiff = statusRank(a.status) - statusRank(b.status);
      if (rankDiff !== 0) return rankDiff;
      const timeA = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const timeB = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return (Number.isFinite(timeB) ? timeB : 0) - (Number.isFinite(timeA) ? timeA : 0);
    });
  });

  function updatePopoverPosition(): void {
    if (!triggerRef || typeof window === "undefined") return;
    const rect = triggerRef.getBoundingClientRect();
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - VIEWPORT_PAD * 2);
    const idealLeft = rect.right - width;
    const left = Math.max(
      VIEWPORT_PAD,
      Math.min(Math.round(idealLeft), Math.round(window.innerWidth - width - VIEWPORT_PAD)),
    );
    const top = Math.round(rect.bottom + POPOVER_GAP);
    const maxHeight = Math.max(180, Math.min(440, window.innerHeight - top - VIEWPORT_PAD));
    setPopoverPos({ top, left, maxHeight });
  }

  function togglePopover(): void {
    if (open()) {
      setOpen(false);
      return;
    }
    updatePopoverPosition();
    setOpen(true);
    requestAnimationFrame(() => updatePopoverPosition());
  }

  createEffect(() => {
    if (!open()) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef?.contains(target) || popoverRef?.contains(target)) {
        return;
      }
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef?.focus();
      }
    };

    const handleResize = () => updatePopoverPosition();

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleResize);

    onCleanup(() => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleResize);
    });
  });

  function handleSelectItem(item: PriorityNotificationItem): void {
    if (item.status === "finishedUnread") {
      props.onMarkItemRead?.(item);
    }
    setOpen(false);
    props.onSelectItem(item);
  }

  const triggerTooltip = createMemo(() => {
    if (awaitingCount() > 0) {
      return zh.triggerTooltip(awaitingCount());
    }
    if (unreadCount() > 0) {
      return zh.triggerTooltip2(unreadCount());
    }
    if (runningCount() > 0) {
      return zh.triggerTooltip3(runningCount());
    }
    return zh.triggerTooltip4;
  });

  return (
    <div class="ag-bell-wrap">
      <button
        ref={(el) => {
          triggerRef = el;
        }}
        type="button"
        class="ag-bell-trigger"
        classList={{
          "is-open": open(),
          "tone-approval": badgeTone() === "approval",
          "tone-unread": badgeTone() === "unread",
          "tone-running": badgeTone() === "running",
        }}
        title={triggerTooltip()}
        aria-label={props.ariaLabel ?? triggerTooltip()}
        aria-haspopup="dialog"
        aria-expanded={open()}
        onClick={togglePopover}
      >
        <Bell size={15} class="ag-bell-icon" />

        <Show when={runningCount() > 0 && attentionCount() === 0}>
          <span class="ag-bell-spin-ring" aria-hidden="true" />
        </Show>

        <Show when={attentionCount() > 0}>
          <span
            class="ag-bell-badge"
            classList={{
              "is-approval": badgeTone() === "approval",
              "is-unread": badgeTone() === "unread",
            }}
          >
            {attentionCount() > 99 ? "99+" : attentionCount()}
          </span>
        </Show>
      </button>

      <Show when={open()}>
        <Portal>
          <div
            ref={(el) => {
              popoverRef = el;
            }}
            class="ag-bell-popover"
            role="dialog"
            aria-label={zh.ariaLabel}
            style={{
              top: `${popoverPos().top}px`,
              left: `${popoverPos().left}px`,
              "max-height": `${popoverPos().maxHeight}px`,
            }}
          >
            <div class="ag-bell-head">
              <div class="ag-bell-head-title">
                <span>{zh.span}</span>
                <Show when={runningCount() > 0}>
                  <span class="ag-bell-head-chip is-running">
                    <Loader2 size={10} class="ag-bell-spinner" />
                    <span>{runningCount()}{zh.span2}</span>
                  </span>
                </Show>
              </div>
              <button
                type="button"
                class="ag-bell-readall"
                disabled={unreadCount() === 0}
                onClick={() => props.onMarkAllRead?.()}
              >
                <CheckCheck size={12} />
                <span>{zh.span3}</span>
              </button>
            </div>

            <div class="ag-bell-list">
              <Show
                when={sortedItems().length > 0}
                fallback={
                  <div class="ag-bell-empty">
                    <Bell size={18} class="ag-bell-empty-icon" />
                    <span>{zh.span4}</span>
                  </div>
                }
              >
                <For each={sortedItems()}>
                  {(item) => {
                    const projectName = () =>
                      item.projectName || pathBasename(item.projectPath);
                    const hostText = () => item.hostLabel || item.hostAlias;
                    const relTime = () => formatRelativeTime(item.updatedAt);

                    return (
                      <button
                        type="button"
                        class="ag-bell-item"
                        classList={{
                          "is-approval": item.status === "awaitingApproval",
                          "is-running": item.status === "running",
                          "is-unread": item.status === "finishedUnread",
                          "is-read": item.status === "finishedRead",
                        }}
                        onClick={() => handleSelectItem(item)}
                      >
                        <span class="ag-bell-item-emblem" aria-hidden="true">
                          <Switch fallback={<CheckCircle2 size={14} />}>
                            <Match when={item.status === "awaitingApproval"}>
                              <ShieldAlert size={14} />
                            </Match>
                            <Match when={item.status === "running"}>
                              <Loader2 size={14} class="ag-bell-spinner" />
                            </Match>
                          </Switch>
                        </span>

                        <span class="ag-bell-item-body">
                          <span class="ag-bell-item-top">
                            <span class="ag-bell-item-title">
                              {item.title || UNTITLED_LABEL}
                            </span>
                            <span
                              class="ag-bell-status-pill"
                              classList={{
                                "is-approval": item.status === "awaitingApproval",
                                "is-running": item.status === "running",
                                "is-unread": item.status === "finishedUnread",
                              }}
                            >
                              {statusLabel(item.status)}
                            </span>
                          </span>

                          <Show when={item.summary}>
                            {(summary) => (
                              <span class="ag-bell-item-summary">{summary()}</span>
                            )}
                          </Show>

                          <span class="ag-bell-item-meta">
                            <span class="ag-bell-meta-chip">{hostText()}</span>
                            <Show when={item.projectPath}>
                              <span class="ag-bell-meta-chip">
                                <Folder size={10} />
                                <span>{projectName()}</span>
                              </span>
                            </Show>
                            <Show when={relTime()}>
                              <span class="ag-bell-meta-time">{relTime()}</span>
                            </Show>
                          </span>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </Show>
            </div>
          </div>
        </Portal>
      </Show>
    </div>
  );
}
