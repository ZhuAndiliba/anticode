import {
  AlertTriangle,
  Check,
  ChevronDown,
  Globe,
  Loader2,
  Monitor,
  Plus,
  RefreshCw,
  Settings,
  Unplug,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import {
  normalizeRemoteStartupMode,
  sortRemoteProfilesForPicker,
} from "../lib/remoteStartup";
import { environmentSwitcherText as t } from "../locales/zh-CN";
import type {
  RemoteClientSessionView,
  RemoteStartupMode,
  RemoteWorkspaceStatus,
  SavedRemoteProfileView,
} from "../types";
import { Badge, Button, ICON_SIZE, ModalShell } from "./ui";
import "./EnvironmentSwitcher.css";

const STARTUP_MODE_ITEMS: readonly { value: RemoteStartupMode; shortLabel: string; fullLabel: string }[] = [
  { value: "ask", shortLabel: t.startupAsk, fullLabel: t.startupAskFull },
  { value: "last", shortLabel: t.startupLast, fullLabel: t.startupLastFull },
  { value: "local", shortLabel: t.startupLocal, fullLabel: t.startupLocalFull },
];

function formatRelativeTime(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return t.relativeUnknown;
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return t.relativeJustNow;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
  return new Date(ms).toLocaleDateString("zh-CN");
}

export type EnvironmentSwitcherPillProps = {
  remoteSession: RemoteClientSessionView | null;
  remoteStatus: RemoteWorkspaceStatus | null;
  switchingId: string | null;
  onSelectLocal: () => void | Promise<void>;
  onSelectProfile: (profile: SavedRemoteProfileView) => void | Promise<void>;
  onRefreshRemote: () => void | Promise<void>;
  onOpenManageRemote: () => void;
  onChangeStartupMode: (mode: RemoteStartupMode) => void | Promise<void>;
  onDisconnectClient?: (clientId?: string) => void | Promise<void>;
  disconnectingClientId?: string | null;
};

export function EnvironmentSwitcherPill(props: EnvironmentSwitcherPillProps) {
  const [open, setOpen] = createSignal(false);
  const [menuPos, setMenuPos] = createSignal<{ left: number; top: number; maxHeight: number } | null>(null);
  let rootRef: HTMLDivElement | undefined;
  let triggerRef: HTMLButtonElement | undefined;
  let menuRef: HTMLDivElement | undefined;

  const isRemote = () => Boolean(props.remoteSession?.connected);
  const isBusy = () => Boolean(props.switchingId);
  const inboundClients = createMemo(() =>
    !isRemote() ? (props.remoteStatus?.connectedClients ?? []) : [],
  );
  const hasInboundClients = () => inboundClients().length > 0;
  const disconnectingId = () => props.disconnectingClientId?.trim() || "";
  const isDisconnectingAny = () => Boolean(disconnectingId());
  const isDisconnectingAll = createMemo(() => {
    const id = disconnectingId();
    if (!id) return false;
    return !inboundClients().some((client) => client.id === id);
  });
  const startupMode = () => normalizeRemoteStartupMode(props.remoteStatus?.startupMode);
  const profiles = createMemo(() =>
    sortRemoteProfilesForPicker(
      props.remoteStatus?.savedProfiles ?? [],
      props.remoteStatus?.lastTarget,
      props.remoteSession?.profileId ?? null,
    ),
  );

  function computePosition() {
    if (!triggerRef || typeof window === "undefined") return;
    const rect = triggerRef.getBoundingClientRect();
    const width = 312;
    const pad = 8;
    const left = Math.max(pad, Math.min(rect.left, window.innerWidth - width - pad));
    const top = Math.min(rect.bottom + 6, window.innerHeight - 140);
    const maxHeight = Math.max(180, window.innerHeight - top - pad);
    setMenuPos({ left, top, maxHeight });
  }

  function toggleMenu() {
    if (open()) {
      setOpen(false);
      return;
    }
    computePosition();
    setOpen(true);
  }

  createEffect(() => {
    if (!open() || typeof window === "undefined") return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (rootRef?.contains(target) || menuRef?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef?.focus();
      }
    };
    const onResize = () => computePosition();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    });
  });

  const triggerTitle = () => {
    const sess = props.remoteSession;
    if (sess?.connected) {
      return t.pillTitleRemote(sess.hostName, sess.address);
    }
    if (hasInboundClients()) {
      return t.pillTitleHostInbound(inboundClients().length);
    }
    return t.pillTitleLocal;
  };

  return (
    <div ref={rootRef} class="env-switcher-root" data-tauri-drag-region="false">
      <button
        ref={triggerRef}
        type="button"
        class="env-switcher-pill"
        classList={{
          "is-remote": isRemote(),
          "is-inbound": hasInboundClients(),
          "is-open": open(),
          "is-busy": isBusy(),
        }}
        title={triggerTitle()}
        aria-label={t.ariaSwitchEnv}
        aria-haspopup="menu"
        aria-expanded={open()}
        onClick={toggleMenu}
      >
        <Show
          when={!isBusy()}
          fallback={<Loader2 size={ICON_SIZE.xs} class="spin env-switcher-icon" />}
        >
          <Show
            when={isRemote() || hasInboundClients()}
            fallback={<Monitor size={ICON_SIZE.xs} class="env-switcher-icon" />}
          >
            <span class="env-switcher-live-dot" aria-hidden="true" />
          </Show>
        </Show>
        <span class="env-switcher-pill-text">
          <Show
            when={!isBusy()}
            fallback={t.switching}
          >
            <Show
              when={props.remoteSession?.connected}
              fallback={
                <Show when={hasInboundClients()} fallback={t.localLabel}>
                  {t.inboundBadge(inboundClients().length)}
                </Show>
              }
            >
              {`${t.remotePrefix} · ${props.remoteSession!.hostName}`}
            </Show>
          </Show>
        </span>
        <ChevronDown size={ICON_SIZE.xs} class="env-switcher-chevron" aria-hidden="true" />
      </button>

      <Show when={open() && menuPos()}>
        {(pos) => (
          <Portal>
            <div
              ref={menuRef}
              role="menu"
              data-ag-overlay="floating"
              aria-label={t.ariaSwitchEnv}
              class="env-switcher-popover"
              style={{
                left: `${pos().left}px`,
                top: `${pos().top}px`,
                "max-height": `${pos().maxHeight}px`,
              }}
            >
              <Show when={props.remoteSession?.connected}>
                {(sess) => (
                  <div class="env-popover-remote-banner">
                    <div class="env-popover-remote-meta">
                      <div class="env-popover-remote-title">
                        <span class="env-switcher-live-dot" aria-hidden="true" />
                        <strong>{props.remoteSession!.hostName}</strong>
                        <Badge tone="success">{t.tlsBadge}</Badge>
                      </div>
                      <span class="env-popover-remote-addr">{props.remoteSession!.address}</span>
                    </div>
                    <div class="env-popover-remote-actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy()}
                        onClick={() => {
                          setOpen(false);
                          void props.onRefreshRemote();
                        }}
                      >
                        <RefreshCw size={ICON_SIZE.xs} />
                        {t.refreshSync}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy()}
                        onClick={() => {
                          setOpen(false);
                          void props.onSelectLocal();
                        }}
                      >
                        <Unplug size={ICON_SIZE.xs} />
                        {t.switchToLocal}
                      </Button>
                    </div>
                    <Show when={sess()}>{null}</Show>
                  </div>
                )}
              </Show>

              <Show when={hasInboundClients()}>
                <div class="env-popover-inbound-banner">
                  <div class="env-popover-inbound-head">
                    <div class="env-popover-inbound-title">
                      <span class="env-switcher-live-dot" aria-hidden="true" />
                      <strong>{t.inboundSectionTitle}</strong>
                      <Badge tone="success">{inboundClients().length}</Badge>
                    </div>
                    <Show when={inboundClients().length > 1 && props.onDisconnectClient}>
                      <Button
                        size="sm"
                        variant="ghost"
                        class="env-popover-disconnect-all"
                        loading={isDisconnectingAll()}
                        disabled={isDisconnectingAny() || isBusy()}
                        onClick={() => void props.onDisconnectClient?.()}
                      >
                        <Show
                          when={isDisconnectingAll()}
                          fallback={<Unplug size={ICON_SIZE.xs} />}
                        >
                          <Loader2 size={ICON_SIZE.xs} class="spin" />
                        </Show>
                        {isDisconnectingAll() ? t.inboundDisconnecting : t.inboundDisconnectAllBtn}
                      </Button>
                    </Show>
                  </div>
                  <div class="env-popover-inbound-list">
                    <For each={inboundClients()}>
                      {(client) => {
                        const disconnectingThis = () => disconnectingId() === client.id;
                        const deviceLabel = () =>
                          client.name?.trim() || client.remoteIp?.trim() || client.id;
                        const deviceSub = () => {
                          const parts: string[] = [];
                          if (client.system?.trim()) parts.push(client.system.trim());
                          if (client.remoteIp?.trim()) parts.push(client.remoteIp.trim());
                          return parts.join(" · ");
                        };
                        return (
                          <div class="env-popover-inbound-row">
                            <div class="env-popover-inbound-info">
                              <span class="env-popover-inbound-name" title={deviceLabel()}>
                                {deviceLabel()}
                              </span>
                              <Show when={deviceSub()}>
                                {(sub) => (
                                  <span class="env-popover-inbound-sub" title={sub()}>
                                    {sub()}
                                  </span>
                                )}
                              </Show>
                            </div>
                            <Show when={props.onDisconnectClient}>
                              <Button
                                size="sm"
                                variant="secondary"
                                class="env-popover-inbound-disconnect"
                                loading={disconnectingThis()}
                                disabled={isDisconnectingAny() || isBusy()}
                                onClick={() => void props.onDisconnectClient?.(client.id)}
                              >
                                <Show
                                  when={disconnectingThis()}
                                  fallback={<Unplug size={ICON_SIZE.xs} />}
                                >
                                  <Loader2 size={ICON_SIZE.xs} class="spin" />
                                </Show>
                                {disconnectingThis() ? t.inboundDisconnecting : t.inboundDisconnectBtn}
                              </Button>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </div>
              </Show>

              <div class="env-popover-section">
                <div class="env-popover-section-title">{t.sectionEnvironments}</div>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={!isRemote()}
                  class="env-popover-item"
                  classList={{ "is-selected": !isRemote() }}
                  disabled={isBusy()}
                  onClick={() => {
                    setOpen(false);
                    if (isRemote()) {
                      void props.onSelectLocal();
                    }
                  }}
                >
                  <Monitor size={ICON_SIZE.sm} class="env-item-icon" />
                  <div class="env-item-body">
                    <span class="env-item-label">{t.localFullTitle}</span>
                    <span class="env-item-sub">{t.localDesc}</span>
                  </div>
                  <Show when={!isRemote()}>
                    <Check size={ICON_SIZE.sm} class="env-item-check" />
                  </Show>
                </button>
              </div>

              <div class="env-popover-section">
                <div class="env-popover-section-title">{t.sectionRemoteHosts}</div>
                <Show
                  when={profiles().length > 0}
                  fallback={<p class="env-popover-empty">{t.emptySavedRemotes}</p>}
                >
                  <For each={profiles()}>
                    {(profile) => {
                      const active = () =>
                        props.remoteSession?.connected === true &&
                        props.remoteSession.profileId === profile.id;
                      const connecting = () => props.switchingId === profile.id;
                      return (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={active()}
                          class="env-popover-item"
                          classList={{ "is-selected": active() }}
                          disabled={isBusy()}
                          onClick={() => {
                            setOpen(false);
                            if (!active()) {
                              void props.onSelectProfile(profile);
                            }
                          }}
                        >
                          <Show
                            when={!connecting()}
                            fallback={<Loader2 size={ICON_SIZE.sm} class="spin env-item-icon" />}
                          >
                            <Globe size={ICON_SIZE.sm} class="env-item-icon" />
                          </Show>
                          <div class="env-item-body">
                            <span class="env-item-label">{profile.name}</span>
                            <span class="env-item-sub">{profile.address}</span>
                          </div>
                          <Show when={active()}>
                            <Check size={ICON_SIZE.sm} class="env-item-check" />
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                </Show>
              </div>

              <Show when={profiles().length > 0}>
                <div class="env-popover-startup">
                  <span class="env-popover-startup-label">{t.startupLabel}</span>
                  <div class="env-startup-segmented" role="group" aria-label={t.startupLabel}>
                    <For each={STARTUP_MODE_ITEMS}>
                      {(item) => (
                        <button
                          type="button"
                          class="env-startup-seg-btn"
                          classList={{ active: startupMode() === item.value }}
                          aria-pressed={startupMode() === item.value}
                          onClick={() => void props.onChangeStartupMode(item.value)}
                        >
                          {item.shortLabel}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>

              <div class="env-popover-footer">
                <button
                  type="button"
                  role="menuitem"
                  class="env-popover-manage-btn"
                  onClick={() => {
                    setOpen(false);
                    props.onOpenManageRemote();
                  }}
                >
                  <Settings size={ICON_SIZE.sm} />
                  <span>{t.manageRemoteAction}</span>
                </button>
              </div>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
}

export type EnvironmentPickerModalProps = {
  mode: "startup" | "switch" | null;
  remoteSession: RemoteClientSessionView | null;
  remoteStatus: RemoteWorkspaceStatus | null;
  switchingId: string | null;
  error: string | null;
  onSelectLocal: () => void | Promise<void>;
  onSelectProfile: (profile: SavedRemoteProfileView) => void | Promise<void>;
  onChangeStartupMode: (mode: RemoteStartupMode) => void | Promise<void>;
  onOpenManageRemote: () => void;
  onClose: () => void;
};

export function EnvironmentPickerModal(props: EnvironmentPickerModalProps) {
  const isOpen = () => props.mode !== null;
  const isStartup = () => props.mode === "startup";
  const isRemote = () => Boolean(props.remoteSession?.connected);
  const isBusy = () => Boolean(props.switchingId);
  const startupMode = () => normalizeRemoteStartupMode(props.remoteStatus?.startupMode);
  const lastTarget = () => props.remoteStatus?.lastTarget?.trim() || null;

  const profiles = createMemo(() =>
    sortRemoteProfilesForPicker(
      props.remoteStatus?.savedProfiles ?? [],
      lastTarget(),
      props.remoteSession?.profileId ?? null,
    ),
  );

  const connectingProfile = createMemo(() => {
    const id = props.switchingId;
    if (!id || id === "local") return null;
    return profiles().find((p) => p.id === id) ?? null;
  });

  function handleClose() {
    if (isBusy()) return;
    if (isStartup()) {
      void props.onSelectLocal();
      return;
    }
    props.onClose();
  }

  return (
    <ModalShell
      open={isOpen()}
      onClose={handleClose}
      size="md"
      title={isStartup() ? t.modalStartupTitle : t.modalSwitchTitle}
      subtitle={isStartup() ? t.modalStartupSubtitle : t.modalSwitchSubtitle}
      closeOnBackdrop={!isStartup() && !isBusy()}
      closeOnEscape={!isBusy()}
      showCloseButton={!isBusy()}
      modalClass="env-picker-modal"
      footer={
        <div class="env-picker-footer">
          <Show when={profiles().length > 0}>
            <div class="env-picker-startup-row">
              <span class="env-popover-startup-label">{t.startupLabel}</span>
              <div class="env-startup-segmented" role="group" aria-label={t.startupLabel}>
                <For each={STARTUP_MODE_ITEMS}>
                  {(item) => (
                    <button
                      type="button"
                      class="env-startup-seg-btn"
                      classList={{ active: startupMode() === item.value }}
                      aria-pressed={startupMode() === item.value}
                      title={item.fullLabel}
                      onClick={() => void props.onChangeStartupMode(item.value)}
                    >
                      {item.shortLabel}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>
          <Button
            size="sm"
            variant="secondary"
            disabled={isBusy()}
            onClick={props.onOpenManageRemote}
          >
            <Plus size={ICON_SIZE.sm} />
            {t.connectNewRemoteAction}
          </Button>
        </div>
      }
    >
      <Show when={connectingProfile()}>
        {(prof) => (
          <div class="env-picker-connecting" role="status">
            <Loader2 size={ICON_SIZE.sm} class="spin" />
            <span>{t.autoConnectingBanner(prof().name, prof().address)}</span>
          </div>
        )}
      </Show>

      <Show when={props.error}>
        {(err) => (
          <div class="env-picker-error" role="alert">
            <AlertTriangle size={ICON_SIZE.sm} />
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <div class="env-picker-list">
        <button
          type="button"
          class="env-picker-card"
          classList={{ "is-current": !isStartup() && !isRemote() }}
          disabled={isBusy()}
          onClick={() => void props.onSelectLocal()}
        >
          <div class="env-picker-card-icon">
            <Show
              when={props.switchingId === "local"}
              fallback={<Monitor size={ICON_SIZE.md} />}
            >
              <Loader2 size={ICON_SIZE.md} class="spin" />
            </Show>
          </div>
          <div class="env-picker-card-body">
            <div class="env-picker-card-head">
              <strong>{t.localFullTitle}</strong>
              <Show when={!isStartup() && !isRemote()}>
                <Badge tone="accent">{t.badgeCurrent}</Badge>
              </Show>
              <Show when={isStartup() && lastTarget() === "local"}>
                <Badge tone="muted">{t.badgeLastUsed}</Badge>
              </Show>
            </div>
            <p>{t.localDesc}</p>
          </div>
        </button>

        <Show
          when={profiles().length > 0}
          fallback={
            <div class="env-picker-empty">
              <p>{t.emptySavedRemotes}</p>
            </div>
          }
        >
          <For each={profiles()}>
            {(profile) => {
              const active = () =>
                !isStartup() &&
                props.remoteSession?.connected === true &&
                props.remoteSession.profileId === profile.id;
              const connecting = () => props.switchingId === profile.id;
              const isLast = () => lastTarget() === profile.id;
              return (
                <button
                  type="button"
                  class="env-picker-card"
                  classList={{ "is-current": active() }}
                  disabled={isBusy()}
                  onClick={() => void props.onSelectProfile(profile)}
                >
                  <div class="env-picker-card-icon is-remote">
                    <Show
                      when={connecting()}
                      fallback={<Globe size={ICON_SIZE.md} />}
                    >
                      <Loader2 size={ICON_SIZE.md} class="spin" />
                    </Show>
                  </div>
                  <div class="env-picker-card-body">
                    <div class="env-picker-card-head">
                      <strong>{profile.name}</strong>
                      <Show when={active()}>
                        <Badge tone="success">{t.badgeConnected}</Badge>
                      </Show>
                      <Show when={!active() && isLast()}>
                        <Badge tone="accent">{t.badgeLastUsed}</Badge>
                      </Show>
                    </div>
                    <p>
                      {profile.address} · {t.lastConnectedPrefix}
                      {formatRelativeTime(profile.lastConnectedMs)}
                    </p>
                  </div>
                </button>
              );
            }}
          </For>
        </Show>
      </div>
    </ModalShell>
  );
}
