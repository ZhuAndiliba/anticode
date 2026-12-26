import { Copy, MessageSquare } from "lucide-solid";
import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import {
  Channel,
  invoke,
  isRemoteWorkspaceConnected,
  localInvoke,
  openBinaryStream,
  remoteSession,
  sendBinaryPacket,
} from "../lib/backend";
import { copyText } from "../lib/clipboard";
import type { RemoteBox } from "../lib/browserCoords";
import {
  CONSOLE_BUFFER_LIMIT,
  NETWORK_BUFFER_LIMIT,
  appendConsoleEntry,
  isNetworkEntryFailed,
  upsertNetworkEntry,
  type BrowserConsoleEntry,
  type BrowserDebugCitation,
  type BrowserNetworkEntry,
} from "../lib/browserDevtools";
import type { BrowserDispatchedKeyPayload } from "../lib/browserIme";
import {
  DEVTOOLS_DEFAULT_HEIGHT,
  classifyBrowserUrl,
  resolveDevtoolsDrawerHeight,
  resolveViewportLayout,
  rewriteLoopbackUrlPort,
  type BrowserScaleMode,
  type BrowserViewportPreset,
} from "../lib/browserLayout";
import {
  BINARY_CHANNEL_KIND,
  decodeMediaFramePacket,
  encodeFrameAckPayload,
  encodePointerMovePayload,
  encodeWheelPayload,
  type DecodedMediaFrame,
} from "../lib/browserMediaProtocol";
import { normalizeBrowserMirrorMode, type BrowserMirrorMode } from "../lib/browserRuntimeView";
import { browserPanelText as zh } from "../locales/zh-CN";
import type {
  BrowserActionOverlayEvent,
  BrowserControlMode,
  BrowserDevtoolsStreamEvent,
  BrowserPortForwardResult,
  BrowserRuntimeStatus,
  BrowserTabInfo,
  TargetKind,
} from "../types";
import { BrowserDevtoolsDrawer } from "./BrowserDevtoolsDrawer";
import { BrowserRuntimeSetupCard } from "./BrowserRuntimeSetupCard";
import { BrowserToolbar } from "./BrowserToolbar";
import { BrowserViewportCanvas } from "./BrowserViewportCanvas";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuEntry } from "./ContextMenu";
import { SlotHost } from "../plugins/SlotHost";
import { ICON_SIZE, ModalShell } from "./ui";
import "./BrowserPanel.css";

const STORAGE_DEVTOOLS_HEIGHT = "ag-browser-devtools-height";

export type BrowserWorkbenchBadgeState = {
  tabCount: number;
  aiControlling: boolean;
  unreadErrors: number;
};

export type BrowserPanelProps = {
  visible: boolean;
  host: string;
  hostKind?: TargetKind;
  mirrorMode?: BrowserMirrorMode | string;
  customMirrorBase?: string;
  downloadProxy?: string;
  expanded: boolean;
  closeActiveTabSeq?: number;
  onToggleExpanded: () => void;
  onSaveMirrorPrefs?: (patch: {
    browserMirrorMode?: BrowserMirrorMode;
    browserCustomMirrorBase?: string;
    browserDownloadProxy?: string;
  }) => Promise<void> | void;
  onOpenBrowserSettings: () => void;
  onCiteDebugContext: (citation: BrowserDebugCitation) => void;
  onOpenSourceLocation?: (sourceUrl: string, line?: number | null, col?: number | null) => void;
  onNotify?: (text: string, kind?: "info" | "success" | "error") => void;
  onBadgeStateChange?: (state: BrowserWorkbenchBadgeState) => void;
};

function readStoredDevtoolsHeight(): number {
  try {
    const n = Number(localStorage.getItem(STORAGE_DEVTOOLS_HEIGHT));
    return Number.isFinite(n) && n >= 140 ? Math.round(n) : DEVTOOLS_DEFAULT_HEIGHT;
  } catch {
    return DEVTOOLS_DEFAULT_HEIGHT;
  }
}

function writeStoredDevtoolsHeight(val: number): void {
  try {
    localStorage.setItem(STORAGE_DEVTOOLS_HEIGHT, String(Math.round(val)));
  } catch {
    // Ignore storage quota errors
  }
}

export function BrowserPanel(props: BrowserPanelProps) {
  let rootEl: HTMLElement | undefined;
  let addressInputEl: HTMLInputElement | undefined;
  let focusCanvasImeFn: (() => void) | undefined;

  // Runtime state
  const [runtimeStatus, setRuntimeStatus] = createSignal<BrowserRuntimeStatus | null>(null);
  const [runtimeProbing, setRuntimeProbing] = createSignal(false);
  const [runtimeError, setRuntimeError] = createSignal<string | null>(null);
  const [hasProbedOnce, setHasProbedOnce] = createSignal(false);

  // Browser tabs & navigation
  const [tabs, setTabs] = createSignal<BrowserTabInfo[]>([]);
  const [activeTabId, setActiveTabId] = createSignal("");
  const [controlMode, setControlMode] = createSignal<BrowserControlMode>("idle");

  // Viewport & layout
  const [preset, setPreset] = createSignal<BrowserViewportPreset>("fit");
  const [mobileRotated, setMobileRotated] = createSignal(false);
  const [scaleMode, setScaleMode] = createSignal<BrowserScaleMode>("contain");
  const [containerSize, setContainerSize] = createSignal({ width: 640, height: 480 });
  const [modalOpen, setModalOpen] = createSignal(false);

  // Stream & canvas metrics
  const [streamId, setStreamId] = createSignal(0);
  const [streamConnecting, setStreamConnecting] = createSignal(false);
  const [latestBitmap, setLatestBitmap] = createSignal<ImageBitmap | null>(null);
  const [frameVersion, setFrameVersion] = createSignal(0);
  const [fps, setFps] = createSignal(0);
  const [rttMs, setRttMs] = createSignal<number | null>(null);
  const [degraded, setDegraded] = createSignal(false);
  const [cursor, setCursor] = createSignal("default");
  const [caretRect, setCaretRect] = createSignal<RemoteBox | null>(null);
  const [overlays, setOverlays] = createSignal<BrowserActionOverlayEvent[]>([]);

  // DevTools drawer
  const [devtoolsOpen, setDevtoolsOpen] = createSignal(false);
  const [devtoolsHeight, setDevtoolsHeight] = createSignal(readStoredDevtoolsHeight());
  const [preserveLog, setPreserveLog] = createSignal(false);
  const [consoleEntries, setConsoleEntries] = createSignal<BrowserConsoleEntry[]>([]);
  const [networkEntries, setNetworkEntries] = createSignal<BrowserNetworkEntry[]>([]);
  const [unreadErrors, setUnreadErrors] = createSignal(0);

  // Port forward state
  const [activeForward, setActiveForward] = createSignal<BrowserPortForwardResult | null>(null);
  const [forwardBusy, setForwardBusy] = createSignal(false);

  // Shift+RightClick quick menu
  const [contextAnchor, setContextAnchor] = createSignal<ContextMenuAnchor | null>(null);

  let disposed = false;
  let clientPacketSeq = 1;
  let lastCloseTabSeq = props.closeActiveTabSeq ?? 0;
  let resizeSyncTimer: number | null = null;
  let lastSyncedResizeKey = "";
  let decodingFrame = false;
  let pendingRawFrame: DecodedMediaFrame | null = null;
  let frameCountWindow = 0;
  let fpsTimer: number | null = null;

  const remoteHostName = createMemo(() =>
    isRemoteWorkspaceConnected() ? remoteSession()?.hostName || "远程电脑" : null,
  );

  const activeTab = createMemo(
    () => tabs().find((t) => t.tabId === activeTabId()) ?? tabs()[0] ?? null,
  );

  const activeUrl = createMemo(() => activeTab()?.url ?? "");

  const viewportLayout = createMemo(() =>
    resolveViewportLayout({
      preset: preset(),
      containerWidth: containerSize().width,
      containerHeight: containerSize().height,
      devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio : 1,
      mobileRotated: mobileRotated(),
      scaleMode: scaleMode(),
      degraded: degraded(),
    }),
  );

  const devtoolsErrorCount = createMemo(() => {
    const cErr = consoleEntries().filter((e) => e.level === "error").length;
    const nErr = networkEntries().filter((e) => isNetworkEntryFailed(e)).length;
    return cErr + nErr;
  });

  // Notify parent workbench tab badge
  createEffect(() => {
    props.onBadgeStateChange?.({
      tabCount: tabs().length,
      aiControlling: controlMode() === "ai_controlling",
      unreadErrors: props.visible ? 0 : unreadErrors(),
    });
  });

  createEffect(() => {
    if (props.visible && unreadErrors() > 0) {
      setUnreadErrors(0);
    }
  });

  // Probe runtime lazily when panel becomes visible
  async function refreshRuntimeStatus() {
    setRuntimeProbing(true);
    setRuntimeError(null);
    try {
      const st = await invoke<BrowserRuntimeStatus>("browser_runtime_status");
      if (!disposed) {
        setRuntimeStatus(st);
        setHasProbedOnce(true);
      }
    } catch (err) {
      if (!disposed) {
        setRuntimeError(err instanceof Error ? err.message : String(err));
        setHasProbedOnce(true);
      }
    } finally {
      if (!disposed) setRuntimeProbing(false);
    }
  }

  async function refreshTabList(ensureOne = false) {
    try {
      const res = await invoke<{ tabs: BrowserTabInfo[]; activeTabId?: string | null }>(
        "browser_tab_list",
      );
      if (disposed) return;
      const list = Array.isArray(res?.tabs) ? res.tabs : [];
      setTabs(list);
      if (res?.activeTabId && list.some((t) => t.tabId === res.activeTabId)) {
        setActiveTabId(res.activeTabId);
      } else if (list.length > 0 && !list.some((t) => t.tabId === activeTabId())) {
        setActiveTabId(list[0].tabId);
      } else if (list.length === 0 && ensureOne) {
        await createTab();
      }
    } catch {
      // Backend might be stopped/sleeping until first tab creation
    }
  }

  createEffect(() => {
    if (!props.visible) return;
    if (!hasProbedOnce() && !runtimeProbing()) {
      void refreshRuntimeStatus();
    }
  });

  // Re-probe when remote workspace session switches
  createEffect(() => {
    remoteHostName();
    if (props.visible) {
      void refreshRuntimeStatus();
    }
  });

  // Load tabs once runtime is installed and panel is visible
  createEffect(() => {
    if (props.visible && runtimeStatus()?.installed) {
      void refreshTabList(false);
    }
  });

  // Respond to Mod+W from main.tsx
  createEffect(() => {
    const seq = props.closeActiveTabSeq ?? 0;
    if (seq === lastCloseTabSeq) return;
    lastCloseTabSeq = seq;
    const id = activeTabId();
    if (id && props.visible && runtimeStatus()?.installed) {
      void closeTab(id);
    }
  });

  // FPS sampling interval while streaming
  createEffect(() => {
    const activeStream = streamId();
    if (!activeStream) {
      setFps(0);
      return;
    }
    frameCountWindow = 0;
    fpsTimer = window.setInterval(() => {
      setFps(frameCountWindow);
      frameCountWindow = 0;
    }, 1000);
    onCleanup(() => {
      if (fpsTimer !== null) {
        window.clearInterval(fpsTimer);
        fpsTimer = null;
      }
    });
  });

  function sendAck(sId: number, frame: DecodedMediaFrame, decodeMs: number, queuedMs: number) {
    if (!sId) return;
    const ackPayload = encodeFrameAckPayload({
      ackFrameSeq: frame.frameSeq,
      cdpSessionId: frame.cdpSessionId,
      clientDecodeMs: decodeMs,
      queuedMs,
    });
    void sendBinaryPacket(
      BINARY_CHANNEL_KIND.MEDIA_INPUT,
      sId,
      ++clientPacketSeq,
      ackPayload,
    ).catch(() => {});
  }

  async function processIncomingFrame(sId: number, frame: DecodedMediaFrame) {
    if (frame.captureTsMs > 0) {
      const delta = Math.max(0, Date.now() - frame.captureTsMs);
      if (delta < 10_000) setRttMs(delta);
    }
    setDegraded(frame.degraded);
    if (frame.preempted) {
      setControlMode("human_takeover");
    } else if (frame.aiControlling) {
      setControlMode("ai_controlling");
    } else if (controlMode() === "ai_controlling") {
      setControlMode("idle");
    }

    if (decodingFrame) {
      // Latest-Frame-Wins: drop previous pending frame and immediately ACK it so CDP never stalls
      if (pendingRawFrame) {
        sendAck(sId, pendingRawFrame, 0, 1);
      }
      pendingRawFrame = frame;
      return;
    }

    decodingFrame = true;
    let current: DecodedMediaFrame | null = frame;
    try {
      while (current && !disposed) {
        const started = performance.now();
        const bytesCopy = new Uint8Array(current.imageBytes.byteLength);
        bytesCopy.set(current.imageBytes);
        const blob = new Blob([bytesCopy], { type: current.mimeType });
        const bitmap = await createImageBitmap(blob);
        const decodeMs = Math.max(0, Math.round(performance.now() - started));
        if (disposed) {
          bitmap.close();
          break;
        }
        const prev = latestBitmap();
        setLatestBitmap(bitmap);
        setFrameVersion((v) => v + 1);
        prev?.close();
        frameCountWindow += 1;
        sendAck(sId, current, decodeMs, 0);

        current = pendingRawFrame;
        pendingRawFrame = null;
      }
    } catch {
      if (current) sendAck(sId, current, 0, 0);
    } finally {
      decodingFrame = false;
    }
  }

  // Subscribe to MediaFrame binary stream + DevTools JSON stream whenever visible + tab active
  createEffect(() => {
    const isVisible = props.visible || modalOpen();
    const installed = Boolean(runtimeStatus()?.installed);
    const tabId = activeTabId();
    if (!isVisible || !installed || !tabId) {
      return;
    }

    let cancelled = false;
    let subscribedStreamId = 0;
    let unsubscribedStream = false;
    let devtoolsSubId = 0;
    let unsubscribedDevtools = false;
    setStreamConnecting(true);

    const unsubscribeStreamOnce = (sid: number) => {
      if (sid <= 0 || unsubscribedStream) return;
      unsubscribedStream = true;
      void invoke("browser_stream_unsubscribe", { streamId: sid }).catch(() => {});
    };

    const unsubscribeDevtoolsOnce = (subId: number) => {
      if (subId <= 0 || unsubscribedDevtools) return;
      unsubscribedDevtools = true;
      void invoke("browser_devtools_unsubscribe", { subscriptionId: subId }).catch(() => {});
    };

    const qualityPreset = isRemoteWorkspaceConnected() ? "remote" : "local";

    void openBinaryStream<{ streamId?: number } | number>(
      "browser_stream_subscribe",
      { tabId, qualityPreset },
      (rawBytes) => {
        if (cancelled || disposed) return;
        const frame = decodeMediaFramePacket(rawBytes);
        if (!frame) return;
        const effectiveStreamId = subscribedStreamId || frame.streamId;
        if (effectiveStreamId > 0 && subscribedStreamId !== effectiveStreamId) {
          subscribedStreamId = effectiveStreamId;
          setStreamId(effectiveStreamId);
        }
        setStreamConnecting(false);
        void processIncomingFrame(effectiveStreamId, frame);
      },
    )
      .then((res) => {
        const sid = typeof res === "number" ? res : res?.streamId ?? 0;
        if (cancelled || disposed) {
          unsubscribeStreamOnce(sid);
          return;
        }
        if (sid > 0) {
          subscribedStreamId = sid;
          setStreamId(sid);
        }
      })
      .catch(() => {
        if (!cancelled && !disposed) setStreamConnecting(false);
      });

    // Subscribe to DevTools / cursor / caret / control / AI overlay events
    const devtoolsChannel = new Channel<BrowserDevtoolsStreamEvent>();
    devtoolsChannel.onmessage = (evt) => {
      if (cancelled || disposed) return;
      handleDevtoolsEvent(evt);
    };
    void invoke<{ subscriptionId?: number } | number>("browser_devtools_subscribe", {
      tabId,
      onEvent: devtoolsChannel,
    })
      .then((res) => {
        const subId = typeof res === "number" ? res : res?.subscriptionId ?? 0;
        if (cancelled || disposed) {
          unsubscribeDevtoolsOnce(subId);
          return;
        }
        if (subId > 0) {
          devtoolsSubId = subId;
        }
      })
      .catch(() => {});

    // Fetch current control status
    void invoke<{ mode?: BrowserControlMode }>("browser_control_status", { tabId })
      .then((st) => {
        if (!cancelled && !disposed && st?.mode) {
          setControlMode(st.mode);
        }
      })
      .catch(() => {});

    onCleanup(() => {
      cancelled = true;
      setStreamConnecting(false);
      pendingRawFrame = null;
      const sid = subscribedStreamId;
      if (sid > 0) {
        setStreamId((prev) => (prev === sid ? 0 : prev));
      }
      unsubscribeStreamOnce(sid);
      unsubscribeDevtoolsOnce(devtoolsSubId);
    });
  });

  // Sync viewport size to Chrome with 150ms debounce
  createEffect(() => {
    const tabId = activeTabId();
    const installed = Boolean(runtimeStatus()?.installed);
    const isVisible = props.visible || modalOpen();
    if (!tabId || !installed || !isVisible) return;
    const layout = viewportLayout();
    const key = `${tabId}:${layout.remoteWidth}x${layout.remoteHeight}@${layout.effectiveDpr}:${layout.mobile ? 1 : 0}`;
    if (key === lastSyncedResizeKey) return;

    if (resizeSyncTimer !== null) window.clearTimeout(resizeSyncTimer);
    resizeSyncTimer = window.setTimeout(() => {
      resizeSyncTimer = null;
      lastSyncedResizeKey = key;
      void invoke("browser_tab_resize", {
        tabId,
        width: layout.remoteWidth,
        height: layout.remoteHeight,
        dpr: layout.effectiveDpr,
        mobile: layout.mobile,
      }).catch(() => {});
    }, 150);
  });

  onCleanup(() => {
    disposed = true;
    if (resizeSyncTimer !== null) window.clearTimeout(resizeSyncTimer);
    if (fpsTimer !== null) window.clearInterval(fpsTimer);
    latestBitmap()?.close();
  });

  function pushOverlay(overlay: BrowserActionOverlayEvent) {
    setOverlays((prev) => [...prev.slice(-7), overlay]);
    const ttl = overlay.kind === "type" ? 950 : 600;
    window.setTimeout(() => {
      if (disposed) return;
      setOverlays((prev) => prev.filter((item) => item.tsMs !== overlay.tsMs));
    }, ttl);
  }

  function handleDevtoolsEvent(evt: BrowserDevtoolsStreamEvent) {
    switch (evt.type) {
      case "console":
        setConsoleEntries((prev) =>
          appendConsoleEntry(
            prev,
            {
              id: `c-${evt.seq}-${evt.timestampMs}`,
              seq: evt.seq,
              level: evt.level,
              text: evt.text,
              stack: evt.stack,
              sourceUrl: evt.sourceUrl,
              lineNumber: evt.lineNumber,
              columnNumber: evt.columnNumber,
              timestampMs: evt.timestampMs,
            },
            CONSOLE_BUFFER_LIMIT,
          ),
        );
        if (evt.level === "error" && !props.visible) {
          setUnreadErrors((n) => n + 1);
        }
        break;
      case "networkRequest":
        setNetworkEntries((prev) =>
          upsertNetworkEntry(
            prev,
            {
              requestId: evt.requestId,
              method: evt.method,
              url: evt.url,
              resourceType: evt.resourceType,
              requestHeaders: evt.requestHeaders,
              postData: evt.postData,
              startedAtMs: evt.startedAtMs,
            },
            NETWORK_BUFFER_LIMIT,
          ),
        );
        break;
      case "networkResponse":
        setNetworkEntries((prev) =>
          upsertNetworkEntry(
            prev,
            {
              requestId: evt.requestId,
              status: evt.status,
              statusText: evt.statusText,
              responseHeaders: evt.responseHeaders,
              mimeType: evt.mimeType,
              encodedDataLength: evt.encodedDataLength,
              durationMs: evt.durationMs,
              failed: false,
            },
            NETWORK_BUFFER_LIMIT,
          ),
        );
        break;
      case "networkFailed":
        setNetworkEntries((prev) =>
          upsertNetworkEntry(
            prev,
            {
              requestId: evt.requestId,
              failed: true,
              errorText: evt.errorText,
              durationMs: evt.durationMs,
            },
            NETWORK_BUFFER_LIMIT,
          ),
        );
        break;
      case "cursor":
        setCursor(evt.cursor || "default");
        break;
      case "caret":
        setCaretRect(evt.rect);
        break;
      case "controlState":
        setControlMode(evt.state.mode);
        break;
      case "aiOverlay":
        pushOverlay(evt.overlay);
        break;
      case "tabUpdated":
        setTabs((prev) => {
          const exists = prev.some((t) => t.tabId === evt.tab.tabId);
          if (!exists) return [...prev, evt.tab];
          return prev.map((t) => (t.tabId === evt.tab.tabId ? { ...t, ...evt.tab } : t));
        });
        break;
      case "tabList":
        setTabs(evt.tabs);
        if (evt.activeTabId) setActiveTabId(evt.activeTabId);
        break;
    }
  }

  async function triggerHumanTakeover(reason = "user_interaction") {
    const tabId = activeTabId();
    if (!tabId || controlMode() !== "ai_controlling") return;
    setControlMode("human_takeover");
    props.onNotify?.(zh.takeoverInterruptedToast, "info");
    try {
      await invoke("browser_control_takeover", { tabId, reason });
    } catch {
      // Ignore takeover race
    }
  }

  async function releaseToAi() {
    const tabId = activeTabId();
    if (!tabId) return;
    setControlMode("idle");
    props.onNotify?.(zh.releasedToAiToast, "success");
    try {
      await invoke("browser_control_release", { tabId });
    } catch {
      // Ignore release error
    }
  }

  async function createTab(initialUrl?: string) {
    const layout = viewportLayout();
    try {
      const created = await invoke<BrowserTabInfo>("browser_tab_create", {
        url: initialUrl || "about:blank",
        viewport: {
          width: layout.remoteWidth,
          height: layout.remoteHeight,
          dpr: layout.effectiveDpr,
          mobile: layout.mobile,
        },
      });
      if (disposed || !created?.tabId) return;
      setTabs((prev) =>
        prev.some((t) => t.tabId === created.tabId) ? prev : [...prev, created],
      );
      setActiveTabId(created.tabId);
      if (!preserveLog()) {
        setConsoleEntries([]);
        setNetworkEntries([]);
      }
    } catch (err) {
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function selectTab(tabId: string) {
    if (tabId === activeTabId()) return;
    setActiveTabId(tabId);
    setCaretRect(null);
    setCursor("default");
    if (!preserveLog()) {
      setConsoleEntries([]);
      setNetworkEntries([]);
    }
    try {
      await invoke("browser_tab_activate", { tabId });
    } catch {
      // Ignore activate error
    }
  }

  async function closeTab(tabId: string) {
    const remaining = tabs().filter((t) => t.tabId !== tabId);
    setTabs(remaining);
    if (activeTabId() === tabId) {
      setActiveTabId(remaining[0]?.tabId ?? "");
    }
    try {
      await invoke("browser_tab_close", { tabId });
    } catch {
      // Ignore close error
    }
  }

  async function navigate(action: "goto" | "back" | "forward" | "reload" | "hardReload" | "stop", url?: string) {
    if (action === "goto" && url) {
      const info = classifyBrowserUrl(url);
      if (info.kind === "blocked") {
        props.onNotify?.(zh.blockedUrlNotice, "error");
        return;
      }
      if (!activeTabId()) {
        await createTab(info.normalized);
        return;
      }
    }
    const tabId = activeTabId();
    if (!tabId) return;
    if (controlMode() === "ai_controlling") {
      void triggerHumanTakeover("user_navigate");
    }
    if (action === "goto" && !preserveLog()) {
      setConsoleEntries([]);
      setNetworkEntries([]);
    }
    try {
      await invoke("browser_tab_navigate", {
        tabId,
        action,
        url: url ?? null,
      });
    } catch (err) {
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function handleOpenExternalOrForward() {
    const url = activeUrl();
    const info = classifyBrowserUrl(url);
    if (!info.canOpenExternal) return;

    // Non-loopback external URL or pure local loopback: directly open in current machine's system browser
    const isRemoteWs = isRemoteWorkspaceConnected();
    const isSshHost = !isRemoteWs && props.hostKind === "ssh";
    if (!info.canForward || (!isRemoteWs && !isSshHost)) {
      try {
        await localInvoke("open_external_url", { url: info.normalized });
      } catch (err) {
        props.onNotify?.(zh.openExternalFailedToast(String(err)), "error");
      }
      return;
    }

    const remotePort = info.port!;
    setForwardBusy(true);
    try {
      const existing = activeForward();
      if (existing && existing.remotePort === remotePort) {
        const mappedUrl = rewriteLoopbackUrlPort(info.normalized, existing.localPort);
        await localInvoke("open_external_url", { url: mappedUrl });
        return;
      }

      if (isRemoteWs) {
        const fwd = await localInvoke<BrowserPortForwardResult>(
          "remote_workspace_tcp_forward_open",
          { remotePort },
        );
        const normalizedFwd: BrowserPortForwardResult = {
          remotePort,
          localPort: fwd.localPort,
          localUrl: rewriteLoopbackUrlPort(info.normalized, fwd.localPort),
          kind: "remote_workspace",
        };
        setActiveForward(normalizedFwd);
        await localInvoke("open_external_url", { url: normalizedFwd.localUrl });
        props.onNotify?.(zh.forwardOpenedToast(remotePort, fwd.localPort), "success");
      } else {
        const fwd = await invoke<BrowserPortForwardResult>("browser_ssh_forward_open", {
          host: props.host,
          remotePort,
        });
        const normalizedFwd: BrowserPortForwardResult = {
          remotePort,
          localPort: fwd.localPort,
          localUrl: rewriteLoopbackUrlPort(info.normalized, fwd.localPort),
          host: props.host,
          kind: "ssh",
        };
        setActiveForward(normalizedFwd);
        await localInvoke("open_external_url", { url: normalizedFwd.localUrl });
        props.onNotify?.(zh.forwardOpenedToast(remotePort, fwd.localPort), "success");
      }
    } catch (err) {
      props.onNotify?.(zh.forwardFailedToast(String(err)), "error");
    } finally {
      if (!disposed) setForwardBusy(false);
    }
  }

  async function handleStopForward() {
    const fwd = activeForward();
    if (!fwd) return;
    setActiveForward(null);
    try {
      if (fwd.kind === "remote_workspace") {
        await localInvoke("remote_workspace_tcp_forward_stop", {
          remotePort: fwd.remotePort,
        });
      } else if (fwd.kind === "ssh") {
        await invoke("browser_ssh_forward_stop", {
          host: fwd.host || props.host,
          remotePort: fwd.remotePort,
        });
      }
    } catch {
      // Ignore stop race
    }
  }

  async function handleFetchNetworkBody(requestId: string) {
    const tabId = activeTabId();
    if (!tabId) return null;
    try {
      const res = await invoke<{ body: string; truncated?: boolean }>("browser_network_body", {
        tabId,
        requestId,
      });
      if (!disposed && res) {
        setNetworkEntries((prev) =>
          upsertNetworkEntry(
            prev,
            {
              requestId,
              responseBody: res.body,
              responseBodyTruncated: Boolean(res.truncated),
            },
            NETWORK_BUFFER_LIMIT,
          ),
        );
        return { body: res.body, truncated: Boolean(res.truncated) };
      }
    } catch {
      // Ignore body load error
    }
    return null;
  }

  function handlePointerMoveBinary(payload: {
    buttons: number;
    modifiers: number;
    x: number;
    y: number;
  }) {
    const sid = streamId();
    if (!sid) return;
    void sendBinaryPacket(
      BINARY_CHANNEL_KIND.MEDIA_INPUT,
      sid,
      ++clientPacketSeq,
      encodePointerMovePayload(payload),
    ).catch(() => {});
  }

  function handleWheelBinary(payload: {
    modifiers: number;
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
  }) {
    const sid = streamId();
    if (!sid) return;
    void sendBinaryPacket(
      BINARY_CHANNEL_KIND.MEDIA_INPUT,
      sid,
      ++clientPacketSeq,
      encodeWheelPayload(payload),
    ).catch(() => {});
  }

  function handleMouseButton(payload: {
    eventType: "mousePressed" | "mouseReleased";
    button: "left" | "middle" | "right" | "back" | "forward" | "none";
    buttons: number;
    clickCount: number;
    modifiers: number;
    x: number;
    y: number;
  }) {
    const tabId = activeTabId();
    if (!tabId) return;
    void invoke("browser_input_mouse", { tabId, ...payload }).catch(() => {});
  }

  function handleInsertText(text: string) {
    const tabId = activeTabId();
    if (!tabId || !text) return;
    void invoke("browser_input_ime_insert", { tabId, text }).catch(() => {});
  }

  function handleDispatchKey(payload: BrowserDispatchedKeyPayload) {
    const tabId = activeTabId();
    if (!tabId) return;
    void invoke("browser_input_key", { tabId, ...payload }).catch(() => {});
  }

  async function handleClipboardCommand(op: "copy" | "cut") {
    const tabId = activeTabId();
    if (!tabId) return;
    try {
      const res = await invoke<{ text?: string } | string>("browser_input_clipboard", {
        tabId,
        op,
      });
      const text = typeof res === "string" ? res : res?.text ?? "";
      if (text) {
        await copyText(text);
      }
    } catch {
      // Ignore clipboard failure
    }
  }

  function handleBrowserShortcutAction(
    action: "reload" | "hardReload" | "back" | "forward" | "newTab" | "focusAddressBar",
  ) {
    if (action === "focusAddressBar") {
      addressInputEl?.focus();
      addressInputEl?.select();
      return;
    }
    if (action === "newTab") {
      void createTab();
      return;
    }
    void navigate(action);
  }

  function handleResizeDevtools(delta: number) {
    const panelH = rootEl?.clientHeight || 600;
    const next = resolveDevtoolsDrawerHeight(devtoolsHeight() + delta, panelH);
    setDevtoolsHeight(next);
    writeStoredDevtoolsHeight(next);
  }

  function handleResetDevtools() {
    setDevtoolsHeight(DEVTOOLS_DEFAULT_HEIGHT);
    writeStoredDevtoolsHeight(DEVTOOLS_DEFAULT_HEIGHT);
  }

  const contextMenuItems = createMemo<ContextMenuEntry[]>(() => [
    {
      id: "copy-url",
      label: zh.copyPageUrl,
      icon: <Copy size={ICON_SIZE.sm} />,
      disabled: !activeUrl(),
      onSelect: () => {
        void copyText(activeUrl()).then((ok) => {
          if (ok) props.onNotify?.(zh.copiedPageUrl, "success");
        });
      },
    },
    {
      id: "cite-url",
      label: zh.devtoolsCiteItem,
      icon: <MessageSquare size={ICON_SIZE.sm} />,
      disabled: !activeUrl(),
      onSelect: () => {
        props.onCiteDebugContext({
          kind: "console",
          label: `Browser 页面 ${activeTab()?.title || activeUrl()}`,
          markdownBody: `# Browser Active Page\nURL: ${activeUrl()}\nTitle: ${activeTab()?.title || ""}`,
        });
      },
    },
  ]);

  function renderWorkspaceBody(isModalView: boolean) {
    return (
      <div class="brw-workspace-body">
        <BrowserToolbar
          tabs={tabs()}
          activeTabId={activeTabId()}
          activeUrl={activeUrl()}
          loading={activeTab()?.loading}
          canGoBack={activeTab()?.canGoBack}
          canGoForward={activeTab()?.canGoForward}
          controlMode={controlMode()}
          remoteWorkspaceHostName={remoteHostName()}
          targetHostKind={props.hostKind}
          fps={fps()}
          rttMs={rttMs()}
          degraded={degraded()}
          viewportPreset={preset()}
          mobileRotated={mobileRotated()}
          scaleMode={scaleMode()}
          zoomPercent={viewportLayout().zoomPercent}
          devtoolsOpen={devtoolsOpen()}
          devtoolsErrorCount={devtoolsErrorCount()}
          expanded={props.expanded}
          isModal={isModalView}
          activeForward={activeForward()}
          forwardBusy={forwardBusy()}
          addressInputRef={(el) => {
            addressInputEl = el;
          }}
          onSelectTab={(id) => void selectTab(id)}
          onCreateTab={() => void createTab()}
          onCloseTab={(id) => void closeTab(id)}
          onNavigate={(url) => void navigate("goto", url)}
          onBack={() => void navigate("back")}
          onForward={() => void navigate("forward")}
          onReload={(hard) => void navigate(hard ? "hardReload" : "reload")}
          onStopLoading={() => void navigate("stop")}
          onTakeover={() => void triggerHumanTakeover("toolbar_button")}
          onReleaseToAi={() => void releaseToAi()}
          onOpenExternalOrForward={() => void handleOpenExternalOrForward()}
          onStopForward={() => void handleStopForward()}
          onChangeViewportPreset={(p) => setPreset(p)}
          onToggleMobileRotate={() => setMobileRotated((r) => !r)}
          onToggleScaleMode={() =>
            setScaleMode((m) => (m === "contain" ? "actual" : "contain"))
          }
          onToggleDevtools={() => setDevtoolsOpen((o) => !o)}
          onToggleExpanded={props.onToggleExpanded}
          onToggleModal={() => setModalOpen((o) => !o)}
          onReturnFocusToCanvas={() => focusCanvasImeFn?.()}
        />

        <BrowserViewportCanvas
          tabId={activeTabId()}
          hasActiveTab={Boolean(activeTabId())}
          connecting={streamConnecting()}
          layout={viewportLayout()}
          preset={preset()}
          cursor={cursor()}
          caretRect={caretRect()}
          rttMs={rttMs()}
          overlays={overlays()}
          latestBitmap={latestBitmap()}
          frameVersion={frameVersion()}
          registerFocusIme={(fn) => {
            focusCanvasImeFn = fn;
          }}
          onContainerResize={(w, h) => setContainerSize({ width: w, height: h })}
          onHumanInteract={() => {
            if (controlMode() === "ai_controlling") {
              void triggerHumanTakeover("canvas_input");
            }
          }}
          onPointerMove={handlePointerMoveBinary}
          onMouseButton={handleMouseButton}
          onWheel={handleWheelBinary}
          onInsertText={handleInsertText}
          onDispatchKey={handleDispatchKey}
          onClipboardCommand={(cmd) => void handleClipboardCommand(cmd)}
          onBrowserShortcutAction={handleBrowserShortcutAction}
          onContextShortcutMenu={(anchor) => setContextAnchor(anchor)}
          onQuickOpenLocalhost={() => void createTab("http://localhost:3000")}
          onCreateBlankTab={() => void createTab("about:blank")}
        />

        <BrowserDevtoolsDrawer
          open={devtoolsOpen()}
          height={devtoolsHeight()}
          pageUrl={activeUrl()}
          consoleEntries={consoleEntries()}
          networkEntries={networkEntries()}
          preserveLog={preserveLog()}
          onTogglePreserveLog={setPreserveLog}
          onClearConsole={() => setConsoleEntries([])}
          onClearNetwork={() => setNetworkEntries([])}
          onFetchNetworkBody={handleFetchNetworkBody}
          onCiteToComposer={(citation) => {
            props.onCiteDebugContext(citation);
            props.onNotify?.(zh.devtoolsCitedToast(citation.label), "success");
          }}
          onOpenSourceLocation={props.onOpenSourceLocation}
          onResizeHeight={handleResizeDevtools}
          onResetHeight={handleResetDevtools}
          onClose={() => setDevtoolsOpen(false)}
        />

        <SlotHost slotId="browser.panel" />
      </div>
    );
  }

  return (
    <section
      ref={rootEl}
      class="brw-panel"
      hidden={!props.visible}
      aria-label={zh.panelAriaLabel}
    >
      <Show
        when={runtimeStatus()?.installed}
        fallback={
          <BrowserRuntimeSetupCard
            status={runtimeStatus()}
            probing={runtimeProbing()}
            error={runtimeError()}
            remoteHostName={remoteHostName()}
            mirrorMode={normalizeBrowserMirrorMode(props.mirrorMode)}
            customMirrorBase={props.customMirrorBase ?? ""}
            downloadProxy={props.downloadProxy ?? ""}
            onSaveMirrorPrefs={props.onSaveMirrorPrefs}
            onRefreshStatus={refreshRuntimeStatus}
            onInstalled={(updated) => {
              setRuntimeStatus(updated);
              void refreshTabList(true);
            }}
            onOpenSettings={props.onOpenBrowserSettings}
          />
        }
      >
        {/* Keep single live mounted stage: inline when closed, portaled inside ModalShell when expanded to standalone modal */}
        <Show when={!modalOpen()}>{renderWorkspaceBody(false)}</Show>

        <ModalShell
          open={modalOpen()}
          onClose={() => setModalOpen(false)}
          size="xl"
          closeOnBackdrop={false}
          closeOnEscape={false}
          showCloseButton={false}
          ariaLabel={zh.panelAriaLabel}
          backdropClass="ag-browser-modal-backdrop"
          modalClass="ag-browser-modal"
          bodyClass="ag-browser-modal-body"
        >
          {renderWorkspaceBody(true)}
        </ModalShell>
      </Show>

      <ContextMenu
        open={Boolean(contextAnchor())}
        anchor={contextAnchor()}
        items={contextMenuItems()}
        onClose={() => setContextAnchor(null)}
      />
    </section>
  );
}
