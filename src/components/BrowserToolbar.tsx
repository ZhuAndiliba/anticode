import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bug,
  Clock,
  Code2,
  Crosshair,
  ExternalLink,
  Globe,
  Hand,
  Loader2,
  Lock,
  Maximize,
  Maximize2,
  MessageSquarePlus,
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
import type { DetectedLocalServer } from "../lib/browserLocalPorts";
import { browserPanelText as zh } from "../locales/zh-CN";
import type {
  BrowserControlMode,
  BrowserEngineMode,
  BrowserPortForwardResult,
  BrowserTabInfo,
} from "../types";
import { Badge, Button, ICON_SIZE, IconButton, Input, Pill } from "./ui";

type UrlSuggestionItem = {
  kind: "running" | "recent";
  url: string;
  displayText: string;
  badge?: string;
};

function formatCompactHostUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const suffix =
      parsed.pathname === "/" && !parsed.search && !parsed.hash
        ? ""
        : `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return `${parsed.host}${suffix}`;
  } catch {
    return rawUrl;
  }
}

function canonicalSuggestionKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}${parsed.hash}`.toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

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
  isHostCollabActive?: boolean;
  inboundClientCount?: number;
  inboundClientNames?: readonly string[];
  hostLocalOverrideNative?: boolean;
  hostMissingChrome?: boolean;
  disconnectingRemote?: boolean;
  detectedLocalServers?: readonly DetectedLocalServer[];
  recentUrls?: readonly string[];
  pickerActive?: boolean;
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
  onTogglePicker?: () => void;
  onCiteCurrentPage?: () => void;
  onOpenExternalOrForward: () => void;
  onStopForward?: () => void;
  onChangeViewportPreset: (preset: BrowserViewportPreset) => void;
  onToggleMobileRotate: () => void;
  onToggleScaleMode: () => void;
  onToggleDevtools: () => void;
  onOpenNativeInspector?: () => void;
  onOpenBrowserSettings: () => void;
  onSwitchToLocalEnv?: () => void;
  onToggleHostLocalOverride?: (overrideNative: boolean) => void;
  onInstallHostChrome?: () => void;
  onDisconnectRemoteClients?: () => void;
  onToggleExpanded: () => void;
  onToggleModal: () => void;
  onReturnFocusToCanvas?: () => void;
  onOverlayStateChange?: () => void;
};

export function BrowserToolbar(props: BrowserToolbarProps) {
  const [urlDraft, setUrlDraft] = createSignal(props.activeUrl || "");
  const [urlFocused, setUrlFocused] = createSignal(false);
  const [urlDirty, setUrlDirty] = createSignal(false);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = createSignal(-1);
  const [overflowOpen, setOverflowOpen] = createSignal(false);
  const [channelOpen, setChannelOpen] = createSignal(false);
  let inputEl: HTMLInputElement | undefined;
  let overflowWrapEl: HTMLDivElement | undefined;
  let channelWrapEl: HTMLDivElement | undefined;

  createEffect(() => {
    const incoming = props.activeUrl || "";
    if (!urlFocused()) {
      setUrlDraft(incoming === "about:blank" ? "" : incoming);
      setUrlDirty(false);
      setActiveSuggestionIdx(-1);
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

  createEffect(() => {
    if (!channelOpen()) return;
    const onPointerDown = (e: MouseEvent) => {
      if (channelWrapEl && e.target instanceof Node && !channelWrapEl.contains(e.target)) {
        setChannelOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setChannelOpen(false);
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

  const canCiteCurrentPage = createMemo(() => {
    const url = (props.activeUrl || "").trim();
    return Boolean(props.activeTabId && url && url !== "about:blank");
  });

  const channelBtnLabel = createMemo(() => {
    const isRemote = Boolean(props.remoteWorkspaceHostName);
    if (isRemote) {
      return props.engineMode === "native" ? zh.channelNativeRemoteShort : zh.channelChromeRemoteShort;
    }
    if (props.isHostCollabActive) {
      return zh.channelCollabChromeShort;
    }
    return props.engineMode === "native" ? zh.channelNativeShort : zh.channelChromeShort;
  });

  const channelBtnTip = createMemo(() => {
    const detail =
      props.engineMode === "native"
        ? props.remoteWorkspaceHostName
          ? zh.hostBadgeNativeRemote(props.remoteWorkspaceHostName)
          : props.nativeEngineLabel || zh.engineNativeTip
        : props.remoteWorkspaceHostName
          ? `${zh.hostBadgeRemote(props.remoteWorkspaceHostName)} · ${metricsTip()}`
          : props.isHostCollabActive
            ? `${zh.channelCollabChromeShort} · ${metricsTip()}`
            : `${zh.engineChromeShort} · ${metricsTip()}`;
    return zh.channelSettingsTip(detail);
  });

  const channelPopoverMeta = createMemo(() => {
    if (props.remoteWorkspaceHostName) {
      return {
        title: zh.channelPopoverTitleRemote(props.remoteWorkspaceHostName),
        desc: zh.channelPopoverDescRemote(props.remoteWorkspaceHostName),
        showMetrics: props.engineMode === "chrome",
      };
    }
    if (props.isHostCollabActive) {
      return {
        title: zh.channelPopoverTitleCollab,
        desc: zh.channelPopoverDescCollab,
        showMetrics: true,
      };
    }
    if (props.engineMode === "native") {
      return {
        title: zh.channelPopoverTitleNative,
        desc: zh.channelPopoverDescNative,
        showMetrics: false,
      };
    }
    return {
      title: zh.channelPopoverTitleChromeLocal,
      desc: zh.channelPopoverDescChromeLocal,
      showMetrics: true,
    };
  });

  const runningSuggestions = createMemo<UrlSuggestionItem[]>(() => {
    const query = urlDirty() ? urlDraft().trim().toLowerCase() : "";
    const out: UrlSuggestionItem[] = [];
    for (const srv of props.detectedLocalServers ?? []) {
      const displayText = formatCompactHostUrl(srv.url);
      if (
        query &&
        !srv.url.toLowerCase().includes(query) &&
        !displayText.toLowerCase().includes(query) &&
        !(srv.label ?? "").toLowerCase().includes(query)
      ) {
        continue;
      }
      out.push({
        kind: "running",
        url: srv.url,
        displayText,
        badge: srv.label && srv.label !== "Local" ? srv.label : undefined,
      });
    }
    return out;
  });

  const recentSuggestions = createMemo<UrlSuggestionItem[]>(() => {
    const query = urlDirty() ? urlDraft().trim().toLowerCase() : "";
    const runningKeys = new Set(runningSuggestions().map((item) => canonicalSuggestionKey(item.url)));
    const out: UrlSuggestionItem[] = [];
    for (const raw of props.recentUrls ?? []) {
      if (runningKeys.has(canonicalSuggestionKey(raw))) continue;
      const displayText = formatCompactHostUrl(raw);
      if (
        query &&
        !raw.toLowerCase().includes(query) &&
        !displayText.toLowerCase().includes(query)
      ) {
        continue;
      }
      out.push({
        kind: "recent",
        url: raw,
        displayText,
      });
    }
    return out;
  });

  const allSuggestions = createMemo<UrlSuggestionItem[]>(() => [
    ...runningSuggestions(),
    ...recentSuggestions(),
  ]);

  const dropdownVisible = createMemo(
    () => urlFocused() && allSuggestions().length > 0,
  );

  // Reset highlighted suggestion when the candidate list shrinks
  createEffect(() => {
    const count = allSuggestions().length;
    if (activeSuggestionIdx() >= count) {
      setActiveSuggestionIdx(count > 0 ? 0 : -1);
    }
  });

  // Notify BrowserPanel whenever any floating overlay changes so native WebView bounds stay synced
  createEffect(() => {
    channelOpen();
    overflowOpen();
    dropdownVisible();
    props.onOverlayStateChange?.();
  });

  function navigateToSuggestion(url: string) {
    const normalized = normalizeBrowserUrlInput(url);
    if (!normalized) return;
    setUrlDraft(normalized);
    setUrlDirty(false);
    setUrlFocused(false);
    setActiveSuggestionIdx(-1);
    props.onNavigate(normalized);
    inputEl?.blur();
    props.onReturnFocusToCanvas?.();
  }

  function submitUrl() {
    const list = allSuggestions();
    const idx = activeSuggestionIdx();
    if (idx >= 0 && idx < list.length) {
      navigateToSuggestion(list[idx].url);
      return;
    }
    const normalized = normalizeBrowserUrlInput(urlDraft());
    if (!normalized) return;
    setUrlDraft(normalized);
    setUrlDirty(false);
    setUrlFocused(false);
    setActiveSuggestionIdx(-1);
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
                    aria-label={tab.aiControlling ? zh.interlockCloseAiTabTip : zh.closeTab}
                    title={tab.aiControlling ? zh.interlockCloseAiTabTip : zh.closeTab}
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
          <div class="brw-channel-wrap" ref={channelWrapEl}>
            <button
              type="button"
              class="brw-channel-btn"
              classList={{
                "is-remote": Boolean(props.remoteWorkspaceHostName),
                "is-collab": Boolean(props.isHostCollabActive),
                "is-open": channelOpen(),
              }}
              title={channelBtnTip()}
              aria-label={channelBtnTip()}
              aria-expanded={channelOpen()}
              aria-haspopup="dialog"
              onClick={() => {
                setOverflowOpen(false);
                setChannelOpen((prev) => !prev);
              }}
            >
              <Show
                when={props.isHostCollabActive || Boolean(props.remoteWorkspaceHostName)}
                fallback={<SlidersHorizontal size={ICON_SIZE.xs} />}
              >
                <span class="brw-channel-dot" aria-hidden="true" />
              </Show>
              <span>{channelBtnLabel()}</span>
            </button>

            <Show when={channelOpen()}>
              <div
                class="brw-channel-popover"
                role="dialog"
                aria-label={zh.channelPopoverAria}
                data-ag-overlay="floating"
              >
                <div class="brw-channel-popover-head">
                  <strong class="brw-channel-popover-title">{channelPopoverMeta().title}</strong>
                  <Badge
                    tone={
                      props.remoteWorkspaceHostName
                        ? "accent"
                        : props.isHostCollabActive
                          ? "success"
                          : "muted"
                    }
                  >
                    {channelBtnLabel()}
                  </Badge>
                </div>
                <p class="brw-channel-popover-desc">{channelPopoverMeta().desc}</p>
                <Show when={channelPopoverMeta().showMetrics}>
                  <div class="brw-channel-popover-metrics">{metricsTip()}</div>
                </Show>
                <Show when={!props.remoteWorkspaceHostName && (props.inboundClientCount ?? 0) > 0}>
                  <div class="brw-channel-popover-clients">
                    <span class="brw-status-dot is-online" aria-hidden="true" />
                    <span>
                      {(props.inboundClientNames ?? []).filter(Boolean).slice(0, 3).join("、") ||
                        `${props.inboundClientCount} 台远程设备`}
                    </span>
                  </div>
                </Show>
                <div class="brw-channel-popover-actions">
                  <Show when={props.remoteWorkspaceHostName && props.onSwitchToLocalEnv}>
                    <Button
                      size="sm"
                      variant="primary"
                      title={zh.clientSwitchToLocalTitle}
                      onClick={() => {
                        setChannelOpen(false);
                        props.onSwitchToLocalEnv?.();
                      }}
                    >
                      {zh.clientSwitchToLocalBtn}
                    </Button>
                  </Show>
                  <Show when={!props.remoteWorkspaceHostName && (props.inboundClientCount ?? 0) > 0}>
                    <Show when={props.isHostCollabActive && props.onToggleHostLocalOverride}>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setChannelOpen(false);
                          props.onToggleHostLocalOverride?.(true);
                        }}
                      >
                        {zh.hostCollabTemporarilyLocalBtn}
                      </Button>
                    </Show>
                    <Show when={props.hostLocalOverrideNative && props.onToggleHostLocalOverride}>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          setChannelOpen(false);
                          props.onToggleHostLocalOverride?.(false);
                        }}
                      >
                        {zh.hostCollabResumeBtn}
                      </Button>
                    </Show>
                    <Show when={props.hostMissingChrome && props.onInstallHostChrome}>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          setChannelOpen(false);
                          props.onInstallHostChrome?.();
                        }}
                      >
                        {zh.hostCollabInstallChromeBtn}
                      </Button>
                    </Show>
                    <Show when={props.onDisconnectRemoteClients}>
                      <Button
                        size="sm"
                        variant="danger"
                        loading={Boolean(props.disconnectingRemote)}
                        onClick={() => {
                          setChannelOpen(false);
                          props.onDisconnectRemoteClients?.();
                        }}
                      >
                        {props.disconnectingRemote
                          ? zh.hostCollabDisconnecting
                          : zh.hostCollabDisconnectBtn}
                      </Button>
                    </Show>
                  </Show>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setChannelOpen(false);
                      props.onOpenBrowserSettings();
                    }}
                  >
                    <SlidersHorizontal size={ICON_SIZE.xs} />
                    {zh.channelPopoverMoreSettingsBtn}
                  </Button>
                </div>
              </div>
            </Show>
          </div>
        </div>
      </div>

      {/* Row 2: Navigation + Address Bar + Quick AI & Viewport Actions */}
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

        <div class="brw-url-wrap">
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
              aria-expanded={dropdownVisible()}
              aria-autocomplete="list"
              placeholder={zh.urlPlaceholder}
              spellcheck={false}
              value={urlDraft()}
              onFocus={(e) => {
                setChannelOpen(false);
                setOverflowOpen(false);
                setUrlFocused(true);
                setUrlDirty(false);
                setActiveSuggestionIdx(-1);
                e.currentTarget.select();
              }}
              onBlur={() => {
                setUrlFocused(false);
                setActiveSuggestionIdx(-1);
              }}
              onInput={(e) => {
                setUrlDraft(e.currentTarget.value);
                setUrlDirty(true);
                setActiveSuggestionIdx(-1);
              }}
              onKeyDown={(e) => {
                if (e.isComposing || e.keyCode === 229) return;
                const list = allSuggestions();
                if (e.key === "ArrowDown" && list.length > 0) {
                  e.preventDefault();
                  setActiveSuggestionIdx((prev) => (prev + 1) % list.length);
                  return;
                }
                if (e.key === "ArrowUp" && list.length > 0) {
                  e.preventDefault();
                  setActiveSuggestionIdx((prev) => (prev <= 0 ? list.length - 1 : prev - 1));
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitUrl();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setUrlDraft(props.activeUrl === "about:blank" ? "" : props.activeUrl);
                  setUrlDirty(false);
                  setUrlFocused(false);
                  setActiveSuggestionIdx(-1);
                  e.currentTarget.blur();
                  props.onReturnFocusToCanvas?.();
                }
              }}
            />
          </div>

          <Show when={dropdownVisible()}>
            <div
              class="brw-url-dropdown"
              role="listbox"
              aria-label={zh.urlDropdownAria}
              data-ag-overlay="floating"
            >
              <Show when={runningSuggestions().length > 0}>
                <div class="brw-url-dropdown-group">
                  <div class="brw-url-dropdown-heading">{zh.urlDropdownRunningGroup}</div>
                  <For each={runningSuggestions()}>
                    {(item, idx) => (
                      <button
                        type="button"
                        role="option"
                        aria-selected={activeSuggestionIdx() === idx()}
                        class="brw-url-dropdown-item"
                        classList={{ "is-selected": activeSuggestionIdx() === idx() }}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setActiveSuggestionIdx(idx())}
                        onClick={() => navigateToSuggestion(item.url)}
                      >
                        <span class="brw-status-dot is-online" aria-hidden="true" />
                        <span class="brw-url-dropdown-text">{item.displayText}</span>
                        <Show when={item.badge}>
                          {(b) => <Badge tone="success">{b()}</Badge>}
                        </Show>
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              <Show when={recentSuggestions().length > 0}>
                <div class="brw-url-dropdown-group">
                  <div class="brw-url-dropdown-heading">{zh.urlDropdownRecentGroup}</div>
                  <For each={recentSuggestions()}>
                    {(item, idx) => {
                      const flatIndex = () => runningSuggestions().length + idx();
                      return (
                        <button
                          type="button"
                          role="option"
                          aria-selected={activeSuggestionIdx() === flatIndex()}
                          class="brw-url-dropdown-item"
                          classList={{ "is-selected": activeSuggestionIdx() === flatIndex() }}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setActiveSuggestionIdx(flatIndex())}
                          onClick={() => navigateToSuggestion(item.url)}
                        >
                          <Clock size={ICON_SIZE.xs} class="brw-url-dropdown-icon" />
                          <span class="brw-url-dropdown-text">{item.displayText}</span>
                        </button>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </div>

        {/* High-priority AI control compact indicator (full action bar renders below toolbar) */}
        <Show when={props.controlMode === "ai_controlling"}>
          <div class="brw-ai-controls" aria-live="polite">
            <Button size="sm" variant="danger" onClick={props.onTakeover}>
              <Hand size={ICON_SIZE.xs} />
              {zh.aiTakeoverBtn}
            </Button>
          </div>
        </Show>

        <Show when={props.controlMode === "human_takeover"}>
          <div class="brw-ai-controls" aria-live="polite" title={zh.humanTakeoverHint}>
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

        {/* AI citation tools + Viewport presets (auto-collapses into overflow menu on narrow panels) */}
        <div class="brw-tools-inline">
          <Show when={props.onTogglePicker}>
            <IconButton
              size="sm"
              variant="ghost"
              active={Boolean(props.pickerActive)}
              disabled={!props.activeTabId}
              class={props.pickerActive ? "brw-picker-btn is-picker-active" : "brw-picker-btn"}
              label={props.pickerActive ? zh.pickElementActiveTitle : zh.pickElementTitle}
              onClick={() => props.onTogglePicker?.()}
            >
              <Crosshair size={ICON_SIZE.sm} />
            </IconButton>
          </Show>

          <Show when={props.onCiteCurrentPage}>
            <IconButton
              size="sm"
              variant="ghost"
              disabled={!canCiteCurrentPage()}
              label={zh.citeCurrentPageTitle}
              onClick={() => props.onCiteCurrentPage?.()}
            >
              <MessageSquarePlus size={ICON_SIZE.sm} />
            </IconButton>
          </Show>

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
            onClick={() => {
              setChannelOpen(false);
              setOverflowOpen((prev) => !prev);
            }}
          >
            <MoreHorizontal size={ICON_SIZE.sm} />
          </IconButton>
          <Show when={overflowOpen()}>
            <div class="brw-overflow-menu" role="menu" data-ag-overlay="floating">
              <Show when={props.onTogglePicker}>
                <button
                  type="button"
                  class="brw-overflow-item"
                  classList={{ "is-active": Boolean(props.pickerActive) }}
                  disabled={!props.activeTabId}
                  onClick={() => {
                    props.onTogglePicker?.();
                    setOverflowOpen(false);
                  }}
                >
                  <Crosshair size={ICON_SIZE.xs} />
                  <span>{props.pickerActive ? zh.pickElementCancelBtn : zh.pickElementBtn}</span>
                </button>
              </Show>
              <Show when={props.onCiteCurrentPage}>
                <button
                  type="button"
                  class="brw-overflow-item"
                  disabled={!canCiteCurrentPage()}
                  onClick={() => {
                    props.onCiteCurrentPage?.();
                    setOverflowOpen(false);
                  }}
                >
                  <MessageSquarePlus size={ICON_SIZE.xs} />
                  <span>{zh.citeCurrentPageBtn}</span>
                </button>
              </Show>
              <Show when={props.onTogglePicker || props.onCiteCurrentPage}>
                <div class="brw-overflow-divider" />
              </Show>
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
