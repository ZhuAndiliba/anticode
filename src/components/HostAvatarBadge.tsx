import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import { Sparkles } from "lucide-solid";
import { ICON_SIZE } from "./ui";
import type { UserQuotaSummary } from "../types";
import { subscriptionIdentity } from "../lib/usageOverview";
import { buildHostQuotaCardModel, computePopoverPosition } from "../lib/hostQuotaCard";
import { messages as t } from "../locales/zh-CN";
import "./HostAvatarBadge.css";

export type HostAvatarBadgeProps = {
  hostLabel: string;
  online: boolean;
  quota?: UserQuotaSummary | null;
  onHoverSync?: () => void;
};

const CLOSE_DELAY_MS = 140;
const DEFAULT_CARD_WIDTH = 272;
const DEFAULT_CARD_HEIGHT = 220;

export function HostAvatarBadge(props: HostAvatarBadgeProps) {
  const [open, setOpen] = createSignal(false);
  const [imgFailed, setImgFailed] = createSignal(false);
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [pos, setPos] = createSignal({ left: 0, top: 0 });

  let triggerRef: HTMLSpanElement | undefined;
  let cardRef: HTMLDivElement | undefined;
  let closeTimer: number | undefined;

  const model = createMemo(() =>
    buildHostQuotaCardModel(
      props.quota,
      props.hostLabel,
      nowMs(),
      t.sidebar.hostQuotaResetReady,
    ),
  );
  const plan = createMemo(() => subscriptionIdentity(props.quota));
  const activeAvatarUrl = createMemo(() => (imgFailed() ? null : model().avatarUrl));

  createEffect(() => {
    // Reset image error state whenever a new avatar URL arrives
    model().avatarUrl;
    setImgFailed(false);
  });

  createEffect(() => {
    if (!props.online && open()) {
      setOpen(false);
    }
  });

  const clearCloseTimer = () => {
    if (closeTimer !== undefined) {
      window.clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  };

  const updatePosition = () => {
    if (!triggerRef) return;
    const rect = triggerRef.getBoundingClientRect();
    const cardW = cardRef?.offsetWidth || DEFAULT_CARD_WIDTH;
    const cardH = cardRef?.offsetHeight || DEFAULT_CARD_HEIGHT;
    const next = computePopoverPosition(
      rect,
      { width: window.innerWidth, height: window.innerHeight },
      { width: cardW, height: cardH },
    );
    setPos({ left: next.left, top: next.top });
  };

  const openPopover = () => {
    clearCloseTimer();
    setNowMs(Date.now());
    props.onHoverSync?.();
    if (!open()) {
      setOpen(true);
    }
    updatePosition();
    window.requestAnimationFrame(() => {
      if (open()) updatePosition();
    });
  };

  const scheduleClose = () => {
    clearCloseTimer();
    closeTimer = window.setTimeout(() => {
      closeTimer = undefined;
      setOpen(false);
    }, CLOSE_DELAY_MS);
  };

  createEffect(() => {
    if (!open()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onViewportChange = () => {
      setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange);
    });
  });

  createEffect(() => {
    if (!open()) return;
    // Re-clamp once quota payload finishes loading and changes card height
    model();
    window.requestAnimationFrame(() => {
      if (open()) updatePosition();
    });
  });

  onCleanup(() => {
    clearCloseTimer();
  });

  const hasDetails = createMemo(
    () =>
      model().pools.length > 0 ||
      model().fallbackModels.length > 0 ||
      model().credits.length > 0,
  );

  return (
    <Show when={props.online}>
      <span
        ref={triggerRef}
        class="host-avatar-trigger"
        classList={{ "has-image": Boolean(activeAvatarUrl()), "is-open": open() }}
        data-plan={plan().style}
        tabIndex={0}
        role="img"
        aria-label={t.sidebar.hostAccountSummary(props.hostLabel)}
        onPointerEnter={openPopover}
        onPointerLeave={scheduleClose}
        onFocus={openPopover}
        onBlur={scheduleClose}
        onClick={(e) => e.stopPropagation()}
      >
        <Show when={activeAvatarUrl()} fallback={<span class="host-avatar-initial">{model().initial}</span>}>
          {(src) => (
            <img
              class="host-avatar-img"
              src={src()}
              alt=""
              draggable={false}
              onError={() => setImgFailed(true)}
            />
          )}
        </Show>
      </span>

      <Show when={open()}>
        <Portal>
          <div
            ref={cardRef}
            class="host-quota-popover"
            role="tooltip"
            style={{
              left: `${pos().left}px`,
              top: `${pos().top}px`,
            }}
            onPointerEnter={clearCloseTimer}
            onPointerLeave={scheduleClose}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="host-quota-head">
              <span
                class="host-quota-head-avatar"
                classList={{ "has-image": Boolean(activeAvatarUrl()) }}
                data-plan={plan().style}
                aria-hidden="true"
              >
                <Show
                  when={activeAvatarUrl()}
                  fallback={<span class="host-avatar-initial">{model().initial}</span>}
                >
                  {(src) => (
                    <img
                      class="host-avatar-img"
                      src={src()}
                      alt=""
                      draggable={false}
                      onError={() => setImgFailed(true)}
                    />
                  )}
                </Show>
              </span>

              <div class="host-quota-identity">
                <div class="host-quota-name-row">
                  <strong class="host-quota-name">{model().displayName}</strong>
                  <span class="host-quota-plan-badge" data-plan={plan().style}>
                    <Sparkles size={ICON_SIZE.xs} />
                    <span>{plan().label}</span>
                  </span>
                </div>
                <span class="host-quota-email">
                  {model().email ||
                    (model().hasQuota ? t.sidebar.hostQuotaUnlinked : t.sidebar.hostQuotaSyncing)}
                </span>
              </div>
            </div>

            <div class="host-quota-divider" />

            <Show
              when={model().hasQuota}
              fallback={<div class="host-quota-empty">{t.sidebar.hostQuotaSyncing}</div>}
            >
              <Show
                when={hasDetails()}
                fallback={<div class="host-quota-empty">{t.sidebar.hostQuotaEmpty}</div>}
              >
                <Show when={model().pools.length > 0}>
                  <div class="host-quota-pools">
                    <For each={model().pools}>
                      {(pool) => (
                        <div class="host-quota-pool">
                          <div class="host-quota-pool-name">{pool.label}</div>
                          <Show when={pool.fiveHour}>
                            {(win) => (
                              <div class="host-quota-row">
                                <span class="host-quota-win">{t.sidebar.hostQuotaWindow5h}</span>
                                <div class="host-quota-bar">
                                  <div
                                    class="host-quota-fill"
                                    data-tone={win().tone}
                                    style={{ width: `${win().pct}%` }}
                                  />
                                </div>
                                <span class="host-quota-pct" data-tone={win().tone}>
                                  {win().pct}%
                                </span>
                                <span
                                  class="host-quota-reset"
                                  aria-hidden={!win().resetLabel || undefined}
                                >
                                  {win().resetLabel || ""}
                                </span>
                              </div>
                            )}
                          </Show>
                          <Show when={pool.weekly}>
                            {(win) => (
                              <div class="host-quota-row">
                                <span class="host-quota-win">{t.sidebar.hostQuotaWindowWeekly}</span>
                                <div class="host-quota-bar">
                                  <div
                                    class="host-quota-fill"
                                    data-tone={win().tone}
                                    style={{ width: `${win().pct}%` }}
                                  />
                                </div>
                                <span class="host-quota-pct" data-tone={win().tone}>
                                  {win().pct}%
                                </span>
                                <span
                                  class="host-quota-reset"
                                  aria-hidden={!win().resetLabel || undefined}
                                >
                                  {win().resetLabel || ""}
                                </span>
                              </div>
                            )}
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <Show when={model().pools.length === 0 && model().fallbackModels.length > 0}>
                  <div class="host-quota-section-title">{t.sidebar.hostQuotaModelsTitle}</div>
                  <div class="host-quota-models">
                    <For each={model().fallbackModels}>
                      {(item) => (
                        <div class="host-quota-model-row">
                          <span class="host-quota-model-label">{item.label}</span>
                          <span class="host-quota-pct" data-tone={item.tone}>
                            {item.pct}%
                          </span>
                          <span
                            class="host-quota-reset"
                            aria-hidden={!item.resetLabel || undefined}
                          >
                            {item.resetLabel || ""}
                          </span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <Show
                  when={
                    model().pools.length === 0 &&
                    model().fallbackModels.length === 0 &&
                    model().credits.length > 0
                  }
                >
                  <div class="host-quota-pools">
                    <For each={model().credits}>
                      {(credit) => (
                        <div class="host-quota-credit-row">
                          <span class="host-quota-credit-label">
                            {credit.kind === "prompt"
                              ? t.sidebar.hostQuotaPromptCredits
                              : t.sidebar.hostQuotaFlowCredits}
                          </span>
                          <span class="host-quota-pct" data-tone={credit.tone}>
                            {credit.monthly != null
                              ? `${credit.remaining} / ${credit.monthly}`
                              : `${credit.remaining}`}
                          </span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
            </Show>
          </div>
        </Portal>
      </Show>
    </Show>
  );
}
