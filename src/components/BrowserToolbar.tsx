import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bug,
  Code2,
  ExternalLink,
  Globe,
  Hand,
  Loader2,
  Lock,
  Maximize,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  RotateCw,
  Server,
  SlidersHorizontal,
  Smartphone,
  SmartphoneNfc,
  Unplug,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import {
  classifyBrowserUrl,
  normalizeBrowserUrlInput,
  type BrowserScaleMode,
  type BrowserViewportPreset,
} from "../lib/browserLayout";
import { browserPanelText as zh } from "../locales/zh-CN";
import type {
  BrowserControlMode,
  BrowserEngineMode,
  BrowserPortForwardResult,
  BrowserTabInfo,
} from "../types";
import { Badge, Button, ICON_SIZE, IconButton, Input, Pill } from "./ui";

export type BrowserToolbarProps = {
  tabs: readonly BrowserTabInfo[];
  activeTabId: string;
  activeUrl: string;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  controlMode: BrowserControlMode;
  engineMode: BrowserEngineMode;
  nativeEngineLabel?: string;
  remoteWorkspaceHostName?: string | null;
  targetHostKind?: "local" | "wsl" | "ssh";
  fps: number;
  rttMs: number | null;
  degraded: boolean;
  viewportPreset: BrowserViewportPreset;
  mobileRotated: boolean;
  scaleMode: BrowserScaleMode;
  zoomPercent: number;
  devtoolsOpen: boolean;
  devtoolsErrorCount: number;
  expanded: boolean;
  isModal: boolean;
  activeForward?: BrowserPortForwardResult | null;
  forwardBusy?: boolean;
  addressInputRef?: (el: HTMLInputElement) => void;
  onSelectTab: (tabId: string) => void;
  onCreateTab: () => void;
  onCloseTab: (tabId: string) => void;
  onNavigate: (url: string) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: (hard?: boolean) => void;
  onStopLoading: () => void;
  onTakeover: () => void;
  onReleaseToAi: () => void;
  onOpenExternalOrForward: () => void;
  onStopForward?: () => void;
  onChangeViewportPreset: (preset: BrowserViewportPreset) => void;
  onToggleMobileRotate: () => void;
  onToggleScaleMode: () => void;
  onToggleDevtools: () => void;
  onOpenNativeInspector?: () => void;
  onOpenBrowserSettings: () => void;
  onToggleExpanded: () => void;
  onToggleModal: () => void;
  onReturnFocusToCanvas?: () => void;
};

export function BrowserToolbar(props: BrowserToolbarProps) {
  const [urlDraft, setUrlDraft] = createSignal(props.activeUrl || "");
  const [urlFocused, setUrlFocused] = createSignal(false);
  const [overflowOpen, setOverflowOpen] = createSignal(false);
  let inputEl: HTMLInputElement | undefined;
  let overflowWrapEl: HTMLDivElement | undefined;

  createEffect(() => {
    const incoming = props.activeUrl || "";
    if (!urlFocused()) {
      setUrlDraft(incoming === "about:blank" ? "" : incoming);
    }
  });

  createEffect(() => {
    if (!overflowOpen()) return;
    const onPointerDown = (e: MouseEvent) => {
      if (overflowWrapEl && e.target instanceof Node && !overflowWrapEl.contains(e.target)) {
        setOverflowOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOverflowOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  const urlInfo = createMemo(() => classifyBrowserUrl(props.activeUrl));

  const needsPortForward = createMemo(() => {
    if (!urlInfo().canForward) return false;
    return Boolean(props.remoteWorkspaceHostName) || props.targetHostKind === "ssh";
  });

  const metricsTip = createMemo(() =>
    zh.hostMetricsTip(props.fps, props.rttMs, props.degraded),
  );

  const channelBtnLabel = createMemo(() => {
    const isRemote = Boolean(props.remoteWorkspaceHostName);
    if (props.engineMode === "native") {
      return isRemote ? zh.channelNativeRemoteShort : zh.channelNativeShort;
    }
    return isRemote ? zh.channelChromeRemoteShort : zh.channelChromeShort;
  });

  const channelBtnTip = createMemo(() => {
    const detail =
      props.engineMode === "native"
        ? props.remoteWorkspaceHostName
          ? zh.hostBadgeNativeRemote(props.remoteWorkspaceHostName)
          : props.nativeEngineLabel || zh.engineNativeTip
        : props.remoteWorkspaceHostName
          ? `${zh.hostBadgeRemote(props.remoteWorkspaceHostName)} · ${metricsTip()}`
          : `${zh.engineChromeShort} · ${metricsTip()}`;
    return zh.channelSettingsTip(detail);
  });

  function submitUrl() {
    const normalized = normalizeBrowserUrlInput(urlDraft());
    if (!normalized) return;
    setUrlDraft(normalized);
    props.onNavigate(normalized);
    inputEl?.blur();
    props.onReturnFocusToCanvas?.();
  }

  return (
    <div class="brw-header" data-tauri-drag-region="false">
      {/* Row 1: Sub-tabs + Host connection pill */}
      <div class="brw-tabbar" role="tablist" aria-label={zh.tabBarAriaLabel}>
        <div class="brw-tabbar-scroll">
          <For each={props.tabs}>
            {(tab) => {
              const active = () => tab.tabId === props.activeTabId;
              return (
                <div
                  role="tab"
                  aria-selected={active()}
                  class="brw-subtab"
                  classList={{ "is-active": active() }}
                  title={tab.url || tab.title || zh.untitledTab}
                  onClick={() => props.onSelectTab(tab.tabId)}
                >
                  <Show when={tab.aiControlling}>
                    <span class="brw-ai-dot" aria-hidden="true" />
                  </Show>
                  <Show
                    when={tab.loading}
                    fallback={<Globe size={ICON_SIZE.xs} class="brw-subtab-icon" />}
                  >
                    <Loader2 size={ICON_SIZE.xs} class="brw-subtab-icon brw-spin" />
                  </Show>
                  <span class="brw-subtab-title">
                    {tab.title || tab.url || zh.untitledTab}
                  </span>
                  <button
                    type="button"
                    class="brw-subtab-close"
                    aria-label={zh.closeTab}
                    title={zh.closeTab}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onCloseTab(tab.tabId);
                    }}
                  >
                    <X size={ICON_SIZE.xs} />
                  </button>
                </div>
              );
            }}
          </For>
          <IconButton
            size="sm"
            variant="ghost"
            label={zh.newTab}
            onClick={props.onCreateTab}
          >
            <Plus size={ICON_SIZE.sm} />
          </IconButton>
        </div>

        <div class="brw-tabbar-meta">
          <Show when={props.engineMode === "chrome" && props.degraded}>
            <Pill tone="warn" title={metricsTip()}>
              {zh.degradedBanner}
            </Pill>
          </Show>
          <button
            type="button"
            class="brw-channel-btn"
            classList={{ "is-remote": Boolean(props.remoteWorkspaceHostName) }}
            title={channelBtnTip()}
            aria-label={channelBtnTip()}
            onClick={props.onOpenBrowserSettings}
          >
            <SlidersHorizontal size={ICON_SIZE.xs} />
            <span>{channelBtnLabel()}</span>
          </button>
        </div>
      </div>

      {/* Row 2: Navigation + Address Bar + Control Actions */}
      <div class="brw-navbar">
        <div class="brw-nav-btns">
          <IconButton
            size="sm"
            variant="ghost"
            label={zh.back}
            disabled={!props.activeTabId || !props.canGoBack}
            onClick={props.onBack}
          >
            <ArrowLeft size={ICON_SIZE.sm} />
          </IconButton>
          <IconButton
            size="sm"
            variant="ghost"
            label={zh.forward}
            disabled={!props.activeTabId || !props.canGoForward}
            onClick={props.onForward}
          >
            <ArrowRight size={ICON_SIZE.sm} />
          </IconButton>
          <Show
            when={!props.loading}
            fallback={
              <IconButton
                size="sm"
                variant="ghost"
                label={zh.stopLoading}
                disabled={!props.activeTabId}
                onClick={props.onStopLoading}
              >
                <X size={ICON_SIZE.sm} />
              </IconButton>
            }
          >
            <IconButton
              size="sm"
              variant="ghost"
              label={zh.reload}
              disabled={!props.activeTabId}
              onClick={(e) => props.onReload(e.shiftKey)}
            >
              <RotateCw size={ICON_SIZE.sm} />
            </IconButton>
          </Show>
        </div>

        <div class="brw-url-box" classList={{ "is-focused": urlFocused() }}>
          <span class="brw-url-prefix" aria-hidden="true">
            <Show when={urlInfo().kind === "localhost"}>
              <Server size={ICON_SIZE.xs} class="brw-url-icon-local" />
            </Show>
            <Show when={urlInfo().kind === "https"}>
              <Lock size={ICON_SIZE.xs} class="brw-url-icon-https" />
            </Show>
            <Show when={urlInfo().kind === "blocked"}>
              <AlertTriangle size={ICON_SIZE.xs} class="brw-url-icon-warn" />
            </Show>
            <Show
              when={
                urlInfo().kind === "http" ||
                urlInfo().kind === "blank" ||
                urlInfo().kind === "invalid"
              }
            >
              <Globe size={ICON_SIZE.xs} class="brw-url-icon-muted" />
            </Show>
          </span>
          <Show when={urlInfo().kind === "localhost"}>
            <Badge tone="success" class="brw-url-local-badge">
              {zh.localServiceBadge}
            </Badge>
          </Show>
          <Input
            ref={(el) => {
              inputEl = el;
              props.addressInputRef?.(el);
            }}
            size="sm"
            class="brw-url-input"
            data-tauri-drag-region="false"
            aria-label={zh.urlInputAria}
            placeholder={zh.urlPlaceholder}
            spellcheck={false}
            value={urlDraft()}
            onFocus={(e) => {
              setUrlFocused(true);
              e.currentTarget.select();
            }}
            onBlur={() => setUrlFocused(false)}
            onInput={(e) => setUrlDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                submitUrl();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setUrlDraft(props.activeUrl === "about:blank" ? "" : props.activeUrl);
                e.currentTarget.blur();
                props.onReturnFocusToCanvas?.();
              }
            }}
          />
        </div>

        {/* High-priority AI control status (never collapses) */}
        <Show when={props.controlMode === "ai_controlling"}>
          <div class="brw-ai-controls" aria-live="polite">
            <Pill tone="accent">
              <span class="brw-ai-dot" aria-hidden="true" />
              {zh.aiControllingBadge}
            </Pill>
            <Button size="sm" variant="danger" onClick={props.onTakeover}>
              <Hand size={ICON_SIZE.xs} />
              {zh.aiTakeoverBtn}
            </Button>
          </div>
        </Show>

        <Show when={props.controlMode === "human_takeover"}>
          <div class="brw-ai-controls" aria-live="polite" title={zh.humanTakeoverHint}>
            <Pill tone="warn">{zh.humanTakeoverBadge}</Pill>
            <Button size="sm" variant="secondary" onClick={props.onReleaseToAi}>
              <Play size={ICON_SIZE.xs} />
              {zh.releaseToAiBtn}
            </Button>
          </div>
        </Show>

        {/* External Open / Port Forward */}
        <Show when={urlInfo().canOpenExternal}>
          <Show
            when={needsPortForward() && urlInfo().port != null}
            fallback={
              <IconButton
                size="sm"
                variant="ghost"
                label={zh.openExternalTitle}
                onClick={props.onOpenExternalOrForward}
              >
                <ExternalLink size={ICON_SIZE.sm} />
              </IconButton>
            }
          >
            <div class="brw-forward-group">
              <Button
                size="sm"
                variant="secondary"
                loading={Boolean(props.forwardBusy)}
                title={
                  props.activeForward
                    ? zh.forwardActiveTip(
                        props.activeForward.remotePort,
                        props.activeForward.localPort,
                      )
                    : zh.openExternalTitle
                }
                onClick={props.onOpenExternalOrForward}
              >
                <Show when={props.activeForward}>
                  <span class="brw-forward-dot" aria-hidden="true" />
                </Show>
                <ExternalLink size={ICON_SIZE.xs} />
                <span class="brw-forward-text">
                  {props.activeForward
                    ? zh.forwardActiveBtn(
                        props.activeForward.remotePort,
                        props.activeForward.localPort,
                      )
                    : zh.forwardAndOpenBtn(urlInfo().port!)}
                </span>
              </Button>
              <Show when={props.activeForward && props.onStopForward}>
                <IconButton
                  size="sm"
                  variant="ghost"
                  label={zh.stopForwardBtn}
                  onClick={props.onStopForward}
                >
                  <Unplug size={ICON_SIZE.xs} />
                </IconButton>
              </Show>
            </div>
          </Show>
        </Show>

        {/* Viewport preset controls (auto-collapses into overflow menu on narrow panels) */}
        <div class="brw-tools-inline">
          <div class="brw-viewport-seg" role="group" aria-label={zh.viewportPresetLabel}>
            <IconButton
              size="sm"
              variant="ghost"
              active={props.viewportPreset === "fit"}
              disabled={!props.activeTabId}
              label={zh.viewportFit}
              onClick={() => props.onChangeViewportPreset("fit")}
            >
              <Maximize size={ICON_SIZE.xs} />
            </IconButton>
            <IconButton
              size="sm"
              variant="ghost"
              active={props.viewportPreset === "desktop"}
              disabled={!props.activeTabId}
              label={zh.viewportDesktop}
              onClick={() => props.onChangeViewportPreset("desktop")}
            >
              <Monitor size={ICON_SIZE.xs} />
            </IconButton>
            <IconButton
              size="sm"
              variant="ghost"
              active={props.viewportPreset === "mobile"}
              disabled={!props.activeTabId}
              label={zh.viewportMobile}
              onClick={() => props.onChangeViewportPreset("mobile")}
            >
              <Smartphone size={ICON_SIZE.xs} />
            </IconButton>
          </div>

          <Show when={props.viewportPreset === "mobile"}>
            <IconButton
              size="sm"
              variant="ghost"
              active={props.mobileRotated}
              disabled={!props.activeTabId}
              label={zh.viewportRotate}
              onClick={props.onToggleMobileRotate}
            >
              <SmartphoneNfc size={ICON_SIZE.xs} />
            </IconButton>
          </Show>

          <Show when={props.engineMode === "chrome" && props.viewportPreset !== "fit"}>
            <button
              type="button"
              class="brw-zoom-pill"
              disabled={!props.activeTabId}
              title={
                props.scaleMode === "contain"
                  ? zh.viewportScaleActual
                  : zh.viewportScaleContain
              }
              onClick={props.onToggleScaleMode}
            >
              {props.zoomPercent}%
            </button>
          </Show>

          <Show when={props.engineMode === "native" && props.onOpenNativeInspector}>
            <IconButton
              size="sm"
              variant="ghost"
              label={zh.openNativeInspector}
              disabled={!props.activeTabId}
              onClick={() => props.onOpenNativeInspector?.()}
            >
              <Code2 size={ICON_SIZE.sm} />
            </IconButton>
          </Show>

          <button
            type="button"
            class="ag-icon-btn ag-icon-btn--sm ag-icon-btn--ghost brw-devtools-btn"
            classList={{
              "is-active": props.devtoolsOpen,
              "has-errors": props.devtoolsErrorCount > 0,
            }}
            aria-label={zh.devtoolsToggle}
            title={zh.devtoolsToggle}
            aria-pressed={props.devtoolsOpen}
            onClick={props.onToggleDevtools}
          >
            <Bug size={ICON_SIZE.sm} />
            <Show when={props.devtoolsErrorCount > 0}>
              <span class="brw-devtools-count">
                {props.devtoolsErrorCount > 99 ? "99+" : props.devtoolsErrorCount}
              </span>
            </Show>
          </button>

          <Show when={!props.isModal}>
            <IconButton
              size="sm"
              variant="ghost"
              active={props.expanded}
              label={props.expanded ? zh.collapseWide : zh.expandWide}
              onClick={props.onToggleExpanded}
            >
              <Show
                when={props.expanded}
                fallback={<PanelLeftClose size={ICON_SIZE.sm} />}
              >
                <PanelLeftOpen size={ICON_SIZE.sm} />
              </Show>
            </IconButton>
          </Show>

          <IconButton
            size="sm"
            variant="ghost"
            active={props.isModal}
            label={props.isModal ? zh.closeModal : zh.openModal}
            onClick={props.onToggleModal}
          >
            <Show when={props.isModal} fallback={<Maximize2 size={ICON_SIZE.sm} />}>
              <Minimize2 size={ICON_SIZE.sm} />
            </Show>
          </IconButton>
        </div>

        {/* Overflow menu shown on narrow container width */}
        <div class="brw-tools-overflow" ref={overflowWrapEl}>
          <IconButton
            size="sm"
            variant="ghost"
            active={overflowOpen()}
            label={zh.moreTools}
            onClick={() => setOverflowOpen((prev) => !prev)}
          >
            <MoreHorizontal size={ICON_SIZE.sm} />
          </IconButton>
          <Show when={overflowOpen()}>
            <div class="brw-overflow-menu" role="menu">
              <button
                type="button"
                class="brw-overflow-item"
                classList={{ "is-active": props.viewportPreset === "fit" }}
                disabled={!props.activeTabId}
                onClick={() => {
                  props.onChangeViewportPreset("fit");
                  setOverflowOpen(false);
                }}
              >
                <Maximize size={ICON_SIZE.xs} />
                <span>{zh.viewportFit}</span>
              </button>
              <button
                type="button"
                class="brw-overflow-item"
                classList={{ "is-active": props.viewportPreset === "desktop" }}
                disabled={!props.activeTabId}
                onClick={() => {
                  props.onChangeViewportPreset("desktop");
                  setOverflowOpen(false);
                }}
              >
                <Monitor size={ICON_SIZE.xs} />
                <span>{zh.viewportDesktop}</span>
              </button>
              <button
                type="button"
                class="brw-overflow-item"
                classList={{ "is-active": props.viewportPreset === "mobile" }}
                disabled={!props.activeTabId}
                onClick={() => {
                  props.onChangeViewportPreset("mobile");
                  setOverflowOpen(false);
                }}
              >
                <Smartphone size={ICON_SIZE.xs} />
                <span>{zh.viewportMobile}</span>
              </button>
              <div class="brw-overflow-divider" />
              <Show when={props.engineMode === "native" && props.onOpenNativeInspector}>
                <button
                  type="button"
                  class="brw-overflow-item"
                  disabled={!props.activeTabId}
                  onClick={() => {
                    props.onOpenNativeInspector?.();
                    setOverflowOpen(false);
                  }}
                >
                  <Code2 size={ICON_SIZE.xs} />
                  <span>{zh.openNativeInspector}</span>
                </button>
              </Show>
              <button
                type="button"
                class="brw-overflow-item"
                classList={{ "is-active": props.devtoolsOpen }}
                onClick={() => {
                  props.onToggleDevtools();
                  setOverflowOpen(false);
                }}
              >
                <Bug size={ICON_SIZE.xs} />
                <span>{zh.devtoolsToggle}</span>
                <Show when={props.devtoolsErrorCount > 0}>
                  <Badge tone="danger" class="brw-overflow-badge">
                    {props.devtoolsErrorCount > 99 ? "99+" : props.devtoolsErrorCount}
                  </Badge>
                </Show>
              </button>
              <Show when={!props.isModal}>
                <button
                  type="button"
                  class="brw-overflow-item"
                  onClick={() => {
                    props.onToggleExpanded();
                    setOverflowOpen(false);
                  }}
                >
                  <PanelLeftClose size={ICON_SIZE.xs} />
                  <span>{props.expanded ? zh.collapseWide : zh.expandWide}</span>
                </button>
              </Show>
              <button
                type="button"
                class="brw-overflow-item"
                onClick={() => {
                  props.onToggleModal();
                  setOverflowOpen(false);
                }}
              >
                <Maximize2 size={ICON_SIZE.xs} />
                <span>{props.isModal ? zh.closeModal : zh.openModal}</span>
              </button>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
