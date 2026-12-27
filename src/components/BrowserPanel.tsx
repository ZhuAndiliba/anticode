import { listen } from "@tauri-apps/api/event";
import { Copy, Globe, MessageSquare, RefreshCw, SlidersHorizontal } from "lucide-solid";
import { Show, batch, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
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
  doesDevtoolsEventBelongToActiveTab,
  doesTabBelongToSession,
  isNetworkEntryFailed,
  normalizeBrowserSessionKey,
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
import {
  buildNativeSyncKey,
  computeNativeVisibility,
  detectHostOverlayObstruction,
  normalizeNativeSyncPayload,
  type NativeStageRect,
} from "../lib/browserNativeOverlay";
import {
  normalizeBrowserEngineMode,
  resolveEffectiveBrowserEngineMode,
} from "../lib/browserRuntimeView";
import { browserPanelText as zh } from "../locales/zh-CN";
import type {
  BrowserActionOverlayEvent,
  BrowserControlMode,
  BrowserDevtoolsStreamEvent,
  BrowserEngineChangedEvent,
  BrowserEngineMode,
  BrowserEngineStatus,
  BrowserPortForwardResult,
  BrowserRuntimeStatus,
  BrowserTabInfo,
  BrowserTabListView,
  TargetKind,
} from "../types";
import { BrowserDevtoolsDrawer } from "./BrowserDevtoolsDrawer";
import { BrowserToolbar } from "./BrowserToolbar";
import { BrowserViewportCanvas } from "./BrowserViewportCanvas";
import { ContextMenu, type ContextMenuAnchor, type ContextMenuEntry } from "./ContextMenu";
import { SlotHost } from "../plugins/SlotHost";
import { Button, EmptyState, ICON_SIZE, ModalShell } from "./ui";
import "./BrowserPanel.css";

const STORAGE_DEVTOOLS_HEIGHT = "ag-browser-devtools-height";

export type BrowserWorkbenchBadgeState = {
  tabCount: number;
  aiControlling: boolean;
  unreadErrors: number;
};

export type BrowserPanelProps = {
  visible: boolean;
  sessionKey: string;
  host: string;
  hostKind?: TargetKind;
  preferredEngineMode?: BrowserEngineMode;
  expanded: boolean;
  closeActiveTabSeq?: number;
  aiActivitySeq?: number;
  consumeSessionMigration?: (fromSessionKey: string, toSessionKey: string) => Promise<void> | null;
  waitForSessionMigration?: () => Promise<void>;
  onToggleExpanded: () => void;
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
  let nativeStageEl: HTMLDivElement | undefined;
  let nativeHostEl: HTMLDivElement | undefined;

  // Dual-engine mode (default: OS-native child WebView locally; auto-switches to remote host Chrome while Remote Workspace is connected)
  const [engineMode, setEngineMode] = createSignal<BrowserEngineMode>(
    resolveEffectiveBrowserEngineMode({
      preferredMode: normalizeBrowserEngineMode(props.preferredEngineMode),
      nativeSupported: true,
      remoteWorkspaceConnected: isRemoteWorkspaceConnected(),
    }),
  );
  const [engineStatus, setEngineStatus] = createSignal<BrowserEngineStatus | null>(null);
  const [hasProbedEngine, setHasProbedEngine] = createSignal(false);
  const [nativeObstructed, setNativeObstructed] = createSignal(false);

  // Chrome runtime state (probed lazily when using Chrome engine)
  const [runtimeStatus, setRuntimeStatus] = createSignal<BrowserRuntimeStatus | null>(null);
  const [runtimeProbing, setRuntimeProbing] = createSignal(false);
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
  let lastAiActivitySeq = props.aiActivitySeq ?? 0;
  let resizeSyncTimer: number | null = null;
  let lastSyncedResizeKey = "";
  let nativeSyncRaf: number | null = null;
  let lastNativeSyncKey = "";
  let decodingFrame = false;
  let pendingRawFrame: DecodedMediaFrame | null = null;
  let frameCountWindow = 0;
  let fpsTimer: number | null = null;
  let sessionSyncToken = 0;
  let lastSessionKey: string | null = null;

  const currentSessionKey = () => normalizeBrowserSessionKey(props.sessionKey);

  function isTabMatchingEngine(tabId: string, mode: BrowserEngineMode): boolean {
    if (!tabId) return false;
    const isNative = tabId.startsWith("nat-");
    return mode === "native" ? isNative : !isNative;
  }

  function browserInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    if (engineMode() === "native") {
      return localInvoke<T>(command, args);
    }
    return invoke<T>(command, args);
  }

  function pushNativeBounds(rect: NativeStageRect | null, visible: boolean) {
    const payload = normalizeNativeSyncPayload(rect, visible);
    const key = buildNativeSyncKey(payload);
    if (key === lastNativeSyncKey) return;
    lastNativeSyncKey = key;
    void localInvoke("browser_native_sync_bounds", payload).catch(() => {});
  }

  function syncNativeBoundsNow() {
    if (disposed) return;
    if (engineMode() !== "native") {
      setNativeObstructed(false);
      pushNativeBounds(null, false);
      return;
    }
    const isPanelVisible = props.visible || modalOpen();
    const hasTab = isTabMatchingEngine(activeTabId(), "native");
    if (nativeStageEl && isPanelVisible) {
      const sr = nativeStageEl.getBoundingClientRect();
      const nextW = Math.round(sr.width);
      const nextH = Math.round(sr.height);
      if (nextW > 0 && nextH > 0) {
        const prev = containerSize();
        if (prev.width !== nextW || prev.height !== nextH) {
          setContainerSize({ width: nextW, height: nextH });
        }
      }
    }
    let stageRect: NativeStageRect | null = null;
    if (nativeHostEl && isPanelVisible && hasTab) {
      const r = nativeHostEl.getBoundingClientRect();
      stageRect = { x: r.left, y: r.top, width: r.width, height: r.height };
    }
    const obstructed =
      isPanelVisible && hasTab ? detectHostOverlayObstruction(stageRect) : false;
    setNativeObstructed(obstructed);
    const visible = computeNativeVisibility({
      panelVisible: isPanelVisible,
      engineMode: engineMode(),
      hasActiveTab: hasTab,
      stageRect,
      hasBlockingOverlay: obstructed,
      documentHidden: typeof document !== "undefined" ? document.hidden : false,
    });
    pushNativeBounds(stageRect, visible);
  }

  function scheduleNativeBoundsSync() {
    if (disposed || nativeSyncRaf !== null) return;
    nativeSyncRaf = window.requestAnimationFrame(() => {
      nativeSyncRaf = null;
      syncNativeBoundsNow();
    });
  }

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

  const isWorkspaceReady = createMemo(() => {
    if (engineMode() === "native") {
      return engineStatus()?.nativeSupported !== false;
    }
    return Boolean(runtimeStatus()?.installed);
  });

  // Probe local native engine capability and persisted engine mode when panel becomes visible
  async function refreshEngineStatus() {
    try {
      const st = await localInvoke<BrowserEngineStatus>("browser_engine_status");
      if (disposed) return;
      setEngineStatus(st);
      setHasProbedEngine(true);
      await applyExternalEngineMode(st.mode, st);
    } catch {
      if (!disposed) {
        setHasProbedEngine(true);
        await applyExternalEngineMode("chrome");
      }
    }
  }

  // Probe Chrome runtime lazily when Chrome engine is active
  async function refreshRuntimeStatus() {
    setRuntimeProbing(true);
    try {
      const st = await invoke<BrowserRuntimeStatus>("browser_runtime_status");
      if (!disposed) {
        setRuntimeStatus(st);
        setHasProbedOnce(true);
      }
    } catch {
      if (!disposed) {
        setHasProbedOnce(true);
      }
    } finally {
      if (!disposed) setRuntimeProbing(false);
    }
  }

  function applyTabListResult(
    res: BrowserTabListView | null | undefined,
    expectedMode: BrowserEngineMode,
    expectedSession: string,
  ): BrowserTabInfo[] {
    const prevActive = activeTabId();
    const list = (Array.isArray(res?.tabs) ? res.tabs : []).filter(
      (t) =>
        isTabMatchingEngine(t.tabId, expectedMode) &&
        doesTabBelongToSession(t, expectedSession),
    );
    let nextActive = "";
    if (
      res?.activeTabId &&
      isTabMatchingEngine(res.activeTabId, expectedMode) &&
      list.some((t) => t.tabId === res.activeTabId)
    ) {
      nextActive = res.activeTabId;
    } else if (list.some((t) => t.tabId === prevActive)) {
      nextActive = prevActive;
    } else if (list.length > 0) {
      nextActive = list[0].tabId;
    }
    batch(() => {
      setTabs(list);
      setActiveTabId(nextActive);
      if (nextActive !== prevActive && !preserveLog()) {
        setConsoleEntries([]);
        setNetworkEntries([]);
        setUnreadErrors(0);
      }
      if (!nextActive) {
        setControlMode("idle");
        setCaretRect(null);
        setCursor("default");
        setOverlays([]);
      }
    });
    lastNativeSyncKey = "";
    scheduleNativeBoundsSync();
    return list;
  }

  async function refreshTabList(ensureOne = false) {
    const expectedMode = engineMode();
    const expectedSession = currentSessionKey();
    try {
      await props.waitForSessionMigration?.();
      if (
        disposed ||
        engineMode() !== expectedMode ||
        currentSessionKey() !== expectedSession
      ) {
        return;
      }
      const res = await browserInvoke<BrowserTabListView>("browser_tab_list", {
        sessionKey: expectedSession,
      });
      if (
        disposed ||
        engineMode() !== expectedMode ||
        currentSessionKey() !== expectedSession
      ) {
        return;
      }
      const list = applyTabListResult(res, expectedMode, expectedSession);
      if (list.length === 0 && ensureOne) {
        await createTab();
      }
    } catch {
      // Backend might be stopped/sleeping until first tab creation
    }
  }

  async function applyExternalEngineMode(
    rawNextMode: BrowserEngineMode,
    nextStatus?: BrowserEngineStatus,
    forceRuntimeReprobe = false,
  ) {
    if (nextStatus && !disposed) {
      setEngineStatus(nextStatus);
    }
    const nativeSupported = (nextStatus ?? engineStatus())?.nativeSupported !== false;
    const nextMode = resolveEffectiveBrowserEngineMode({
      preferredMode: normalizeBrowserEngineMode(rawNextMode),
      nativeSupported,
      remoteWorkspaceConnected: isRemoteWorkspaceConnected(),
    });

    if (nextMode === engineMode()) {
      if (nextMode === "chrome" && (forceRuntimeReprobe || (!runtimeStatus()?.installed && !runtimeProbing()))) {
        if (forceRuntimeReprobe) {
          setRuntimeStatus(null);
        }
        await refreshRuntimeStatus();
        if (
          forceRuntimeReprobe &&
          !disposed &&
          engineMode() === "chrome" &&
          runtimeStatus()?.installed
        ) {
          const expectedSession = currentSessionKey();
          try {
            const res = await browserInvoke<BrowserTabListView>("browser_session_set", {
              sessionKey: expectedSession,
            });
            if (!disposed && engineMode() === "chrome" && currentSessionKey() === expectedSession) {
              applyTabListResult(res, "chrome", expectedSession);
            }
          } catch {
            await refreshTabList(false);
          }
        }
      }
      return;
    }

    const expectedSession = currentSessionKey();
    // Always hide native child WebViews before switching away from native
    if (engineMode() === "native") {
      pushNativeBounds(null, false);
    }
    if (disposed) return;
    batch(() => {
      if (forceRuntimeReprobe) {
        setRuntimeStatus(null);
      }
      setTabs([]);
      setActiveTabId("");
      setControlMode("idle");
      setCaretRect(null);
      setCursor("default");
      setOverlays([]);
      if (!preserveLog()) {
        setConsoleEntries([]);
        setNetworkEntries([]);
        setUnreadErrors(0);
      }
      setEngineMode(nextMode);
    });
    if (nextMode === "chrome") {
      await refreshRuntimeStatus();
      if (
        !disposed &&
        engineMode() === "chrome" &&
        currentSessionKey() === expectedSession &&
        runtimeStatus()?.installed
      ) {
        try {
          const res = await browserInvoke<BrowserTabListView>("browser_session_set", {
            sessionKey: expectedSession,
          });
          if (
            !disposed &&
            engineMode() === "chrome" &&
            currentSessionKey() === expectedSession
          ) {
            applyTabListResult(res, "chrome", expectedSession);
          }
        } catch {
          await refreshTabList(false);
        }
      }
    } else {
      try {
        const res = await browserInvoke<BrowserTabListView>("browser_session_set", {
          sessionKey: expectedSession,
        });
        if (
          !disposed &&
          engineMode() === "native" &&
          currentSessionKey() === expectedSession
        ) {
          applyTabListResult(res, "native", expectedSession);
        }
      } catch {
        await refreshTabList(false);
      }
    }
  }

  // Scheme A: Per-session browser isolation (switch native visibility + tab list immediately on session change)
  createEffect(() => {
    const nextSession = currentSessionKey();
    const prevSession = lastSessionKey;
    if (prevSession === nextSession) return;
    lastSessionKey = nextSession;

    const token = ++sessionSyncToken;
    const expectedMode = engineMode();
    const migrationPromise =
      prevSession !== null
        ? props.consumeSessionMigration?.(prevSession, nextSession) ?? null
        : null;

    // On a regular session switch (not an in-place temp->real upgrade), immediately hide
    // any active native child WebView and wipe the previous session's UI state.
    if (prevSession !== null && !migrationPromise) {
      if (expectedMode === "native") {
        pushNativeBounds(null, false);
      }
      batch(() => {
        setTabs([]);
        setActiveTabId("");
        setConsoleEntries([]);
        setNetworkEntries([]);
        setUnreadErrors(0);
        setControlMode("idle");
        setCaretRect(null);
        setCursor("default");
        setOverlays([]);
      });
    }

    void (async () => {
      try {
        if (migrationPromise) {
          await migrationPromise;
        } else {
          await props.waitForSessionMigration?.();
        }
        if (disposed || token !== sessionSyncToken || currentSessionKey() !== nextSession) {
          return;
        }
        const modeAtCall = engineMode();
        const res = await browserInvoke<BrowserTabListView>("browser_session_set", {
          sessionKey: nextSession,
        });
        if (
          disposed ||
          token !== sessionSyncToken ||
          currentSessionKey() !== nextSession ||
          engineMode() !== modeAtCall
        ) {
          return;
        }
        applyTabListResult(res, modeAtCall, nextSession);
      } catch {
        if (!disposed && token === sessionSyncToken && currentSessionKey() === nextSession) {
          lastNativeSyncKey = "";
          scheduleNativeBoundsSync();
        }
      }
    })();
  });

  createEffect(() => {
    if (!props.visible && !modalOpen()) return;
    if (!hasProbedEngine()) {
      void refreshEngineStatus();
    }
  });

  // Keep synced when preferredEngineMode setting or Remote Workspace connection state changes
  let lastRemoteConnected = isRemoteWorkspaceConnected();
  let lastRemoteHost = remoteHostName();
  createEffect(() => {
    const remoteConnected = isRemoteWorkspaceConnected();
    const currentRemoteHost = remoteHostName();
    const preferred = normalizeBrowserEngineMode(
      props.preferredEngineMode ?? engineStatus()?.mode ?? "native",
    );
    const remoteChanged =
      remoteConnected !== lastRemoteConnected || currentRemoteHost !== lastRemoteHost;
    lastRemoteConnected = remoteConnected;
    lastRemoteHost = currentRemoteHost;

    if (!remoteChanged && !hasProbedEngine()) return;
    const targetMode = resolveEffectiveBrowserEngineMode({
      preferredMode: preferred,
      nativeSupported: engineStatus()?.nativeSupported !== false,
      remoteWorkspaceConnected: remoteConnected,
    });
    if (remoteChanged || targetMode !== untrack(engineMode)) {
      void applyExternalEngineMode(preferred, undefined, remoteChanged);
    }
  });

  // Probe Chrome runtime when entering Chrome mode or returning to a visible panel while Chrome is not yet installed
  createEffect(() => {
    const isVisible = props.visible || modalOpen();
    const mode = engineMode();
    if (!isVisible || mode !== "chrome") return;
    const alreadyInstalled = untrack(() => Boolean(runtimeStatus()?.installed));
    const currentlyProbing = untrack(() => runtimeProbing());
    if (!alreadyInstalled && !currentlyProbing) {
      void refreshRuntimeStatus();
    }
  });

  // Load tabs once active engine is ready and panel is visible
  createEffect(() => {
    const mode = engineMode();
    if ((props.visible || modalOpen()) && isWorkspaceReady()) {
      void mode;
      void refreshTabList(false);
    }
  });

  // Listen for AI/remote-opened native & Chrome tabs, engine switches & security notices
  createEffect(() => {
    let unlistenActivity: (() => void) | null = null;
    let unlistenChromeActivity: (() => void) | null = null;
    let unlistenNotice: (() => void) | null = null;
    let unlistenEngineChanged: (() => void) | null = null;
    let chromeActivityTimer: number | null = null;
    void listen<{ sessionKey?: string; tabId?: string } | null>(
      "browser-native-tab-activity",
      (event) => {
        if (disposed || engineMode() !== "native") return;
        const payloadSession = event.payload?.sessionKey;
        if (
          payloadSession &&
          !doesTabBelongToSession({ sessionKey: payloadSession }, currentSessionKey())
        ) {
          return;
        }
        void refreshTabList(false);
      },
    )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenActivity = fn;
        }
      })
      .catch(() => {});
    void listen<{ action?: string; sessionKey?: string; tabId?: string } | null>(
      "browser-chrome-tab-activity",
      (event) => {
        if (disposed || engineMode() !== "chrome") return;
        const payloadSession = event.payload?.sessionKey;
        if (
          payloadSession &&
          !doesTabBelongToSession({ sessionKey: payloadSession }, currentSessionKey())
        ) {
          return;
        }
        if (!runtimeStatus()?.installed && !runtimeProbing()) {
          void refreshRuntimeStatus();
        }
        if (chromeActivityTimer !== null) {
          window.clearTimeout(chromeActivityTimer);
        }
        chromeActivityTimer = window.setTimeout(() => {
          chromeActivityTimer = null;
          if (!disposed && engineMode() === "chrome") {
            void refreshTabList(false);
          }
        }, 120);
      },
    )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenChromeActivity = fn;
        }
      })
      .catch(() => {});
    void listen<BrowserEngineChangedEvent>("browser-engine-changed", (event) => {
      if (disposed || !event.payload) return;
      void applyExternalEngineMode(event.payload.mode, event.payload.status);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenEngineChanged = fn;
        }
      })
      .catch(() => {});
    void listen<{ message?: string; kind?: "info" | "success" | "error" }>(
      "browser-native-notice",
      (event) => {
        if (disposed) return;
        const msg = event.payload?.message;
        if (msg) {
          props.onNotify?.(msg, event.payload?.kind ?? "info");
        }
      },
    )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenNotice = fn;
        }
      })
      .catch(() => {});
    onCleanup(() => {
      if (chromeActivityTimer !== null) {
        window.clearTimeout(chromeActivityTimer);
      }
      unlistenActivity?.();
      unlistenChromeActivity?.();
      unlistenEngineChanged?.();
      unlistenNotice?.();
    });
  });

  // Respond to Mod+W from main.tsx
  createEffect(() => {
    const seq = props.closeActiveTabSeq ?? 0;
    if (seq === lastCloseTabSeq) return;
    lastCloseTabSeq = seq;
    const id = activeTabId();
    if (id && props.visible && isWorkspaceReady()) {
      void closeTab(id);
    }
  });

  // Immediately refresh tab list & sync native bounds when AI performs browser activity
  createEffect(() => {
    const seq = props.aiActivitySeq ?? 0;
    if (seq === lastAiActivitySeq) return;
    lastAiActivitySeq = seq;
    if ((props.visible || modalOpen()) && isWorkspaceReady()) {
      void refreshTabList(false);
      lastNativeSyncKey = "";
      scheduleNativeBoundsSync();
    }
  });

  // Keep native child WebView bounds & overlay obstruction avoidance continuously synchronized
  createEffect(() => {
    const mode = engineMode();
    const isVisible = props.visible || modalOpen();
    const tabId = activeTabId();
    // Subscribe to reactive layout signals that can shift the native host rect
    preset();
    mobileRotated();
    devtoolsOpen();
    devtoolsHeight();
    props.expanded;
    contextAnchor();

    scheduleNativeBoundsSync();

    if (mode !== "native" || !isVisible || !tabId) {
      return;
    }

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            // Defer layout reads & state updates into rAF to prevent ResizeObserver loop errors.
            scheduleNativeBoundsSync();
          })
        : null;
    if (ro && nativeStageEl) ro.observe(nativeStageEl);
    if (ro && nativeHostEl) ro.observe(nativeHostEl);

    const onWindowLayout = () => scheduleNativeBoundsSync();
    window.addEventListener("resize", onWindowLayout);
    window.addEventListener("scroll", onWindowLayout, true);
    window.addEventListener("transitionend", onWindowLayout, true);
    window.addEventListener("animationstart", onWindowLayout, true);
    window.addEventListener("animationend", onWindowLayout, true);
    document.addEventListener("visibilitychange", onWindowLayout);
    document.addEventListener("toggle", onWindowLayout, true);
    document.addEventListener("close", onWindowLayout, true);

    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            scheduleNativeBoundsSync();
          })
        : null;
    if (mo && document.body) {
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          "class",
          "style",
          "hidden",
          "aria-hidden",
          "open",
          "data-state",
          "data-ag-overlay",
        ],
      });
    }

    onCleanup(() => {
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener("resize", onWindowLayout);
      window.removeEventListener("scroll", onWindowLayout, true);
      window.removeEventListener("transitionend", onWindowLayout, true);
      window.removeEventListener("animationstart", onWindowLayout, true);
      window.removeEventListener("animationend", onWindowLayout, true);
      document.removeEventListener("visibilitychange", onWindowLayout);
      document.removeEventListener("toggle", onWindowLayout, true);
      document.removeEventListener("close", onWindowLayout, true);
    });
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

  // Subscribe to MediaFrame binary stream (Chrome only) + DevTools JSON stream (both engines)
  createEffect(() => {
    const mode = engineMode();
    const expectedSession = currentSessionKey();
    const isVisible = props.visible || modalOpen();
    const ready = isWorkspaceReady();
    const tabId = activeTabId();
    if (!isVisible || !ready || !tabId || !isTabMatchingEngine(tabId, mode)) {
      return;
    }

    let cancelled = false;
    let subscribedStreamId = 0;
    let unsubscribedStream = false;
    let devtoolsSubId = 0;
    let unsubscribedDevtools = false;

    const unsubscribeStreamOnce = (sid: number) => {
      if (sid <= 0 || unsubscribedStream) return;
      unsubscribedStream = true;
      void invoke("browser_stream_unsubscribe", { streamId: sid }).catch(() => {});
    };

    const unsubscribeDevtoolsOnce = (subId: number) => {
      if (subId <= 0 || unsubscribedDevtools) return;
      unsubscribedDevtools = true;
      void browserInvoke("browser_devtools_unsubscribe", { subscriptionId: subId }).catch(() => {});
    };

    if (mode === "chrome") {
      setStreamConnecting(true);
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
    } else {
      setStreamConnecting(false);
    }

    // Subscribe to DevTools / cursor / caret / control / AI overlay events
    const devtoolsChannel = new Channel<BrowserDevtoolsStreamEvent>();
    devtoolsChannel.onmessage = (evt) => {
      if (
        cancelled ||
        disposed ||
        engineMode() !== mode ||
        currentSessionKey() !== expectedSession
      ) {
        return;
      }
      handleDevtoolsEvent(evt);
    };
    void browserInvoke<{ subscriptionId?: number } | number>("browser_devtools_subscribe", {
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
    void browserInvoke<{ mode?: BrowserControlMode }>("browser_control_status", { tabId })
      .then((st) => {
        if (
          !cancelled &&
          !disposed &&
          activeTabId() === tabId &&
          currentSessionKey() === expectedSession &&
          st?.mode
        ) {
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

  // Sync viewport size to Chrome with 150ms debounce (Chrome engine only)
  createEffect(() => {
    const mode = engineMode();
    const tabId = activeTabId();
    const installed = Boolean(runtimeStatus()?.installed);
    const isVisible = props.visible || modalOpen();
    if (mode !== "chrome" || !tabId || !isTabMatchingEngine(tabId, "chrome") || !installed || !isVisible) return;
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
    if (nativeSyncRaf !== null) window.cancelAnimationFrame(nativeSyncRaf);
    if (fpsTimer !== null) window.clearInterval(fpsTimer);
    void localInvoke("browser_native_sync_bounds", {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      visible: false,
    }).catch(() => {});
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
    const curActiveTabId = activeTabId();
    const curSession = currentSessionKey();
    const curMode = engineMode();
    switch (evt.type) {
      case "console":
        if (!doesDevtoolsEventBelongToActiveTab(evt.tabId, curActiveTabId)) break;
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
        if (!doesDevtoolsEventBelongToActiveTab(evt.tabId, curActiveTabId)) break;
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
        if (!doesDevtoolsEventBelongToActiveTab(evt.tabId, curActiveTabId)) break;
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
        if (!doesDevtoolsEventBelongToActiveTab(evt.tabId, curActiveTabId)) break;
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
        if (!doesDevtoolsEventBelongToActiveTab(evt.tabId, curActiveTabId)) break;
        setCursor(evt.cursor || "default");
        break;
      case "caret":
        if (!doesDevtoolsEventBelongToActiveTab(evt.tabId, curActiveTabId)) break;
        setCaretRect(evt.rect);
        break;
      case "controlState":
        if (!doesDevtoolsEventBelongToActiveTab(evt.tabId, curActiveTabId)) break;
        setControlMode(evt.state.mode);
        break;
      case "aiOverlay":
        if (!doesDevtoolsEventBelongToActiveTab(evt.overlay?.tabId, curActiveTabId)) break;
        pushOverlay(evt.overlay);
        break;
      case "tabUpdated":
        if (
          !isTabMatchingEngine(evt.tab.tabId, curMode) ||
          !doesTabBelongToSession(evt.tab, curSession)
        ) {
          break;
        }
        setTabs((prev) => {
          const exists = prev.some((t) => t.tabId === evt.tab.tabId);
          if (!exists) return [...prev, evt.tab];
          return prev.map((t) => (t.tabId === evt.tab.tabId ? { ...t, ...evt.tab } : t));
        });
        break;
      case "tabList": {
        if (
          evt.sessionKey &&
          !doesTabBelongToSession({ sessionKey: evt.sessionKey }, curSession)
        ) {
          break;
        }
        applyTabListResult(
          { tabs: evt.tabs, activeTabId: evt.activeTabId },
          curMode,
          curSession,
        );
        break;
      }
    }
  }

  async function triggerHumanTakeover(reason = "user_interaction") {
    const tabId = activeTabId();
    if (!tabId || controlMode() !== "ai_controlling") return;
    setControlMode("human_takeover");
    props.onNotify?.(zh.takeoverInterruptedToast, "info");
    try {
      await browserInvoke("browser_control_takeover", { tabId, reason });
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
      await browserInvoke("browser_control_release", { tabId });
    } catch {
      // Ignore release error
    }
  }

  /**
   * When using the local OS-native WebView while connected to a Remote Workspace or SSH host,
   * automatically forward `localhost:<port>` over WSS/SSH so the local native browser renders
   * the remote dev server directly with zero pixel streaming.
   */
  async function resolveNativeNavigationUrl(rawUrl: string): Promise<string> {
    if (engineMode() !== "native") return rawUrl;
    const info = classifyBrowserUrl(rawUrl);
    if (!info.canForward || info.port == null) return rawUrl;
    const isRemoteWs = isRemoteWorkspaceConnected();
    const isSshHost = !isRemoteWs && props.hostKind === "ssh";
    if (!isRemoteWs && !isSshHost) return rawUrl;

    const remotePort = info.port;
    const existing = activeForward();
    if (existing && existing.remotePort === remotePort) {
      return rewriteLoopbackUrlPort(info.normalized, existing.localPort);
    }

    setForwardBusy(true);
    try {
      if (isRemoteWs) {
        const fwd = await localInvoke<BrowserPortForwardResult>(
          "remote_workspace_tcp_forward_open",
          { remotePort },
        );
        const mapped = rewriteLoopbackUrlPort(info.normalized, fwd.localPort);
        setActiveForward({
          remotePort,
          localPort: fwd.localPort,
          localUrl: mapped,
          kind: "remote_workspace",
        });
        props.onNotify?.(zh.nativeAutoForwardToast(remotePort, fwd.localPort), "success");
        return mapped;
      }
      const fwd = await invoke<BrowserPortForwardResult>("browser_ssh_forward_open", {
        host: props.host,
        remotePort,
      });
      const mapped = rewriteLoopbackUrlPort(info.normalized, fwd.localPort);
      setActiveForward({
        remotePort,
        localPort: fwd.localPort,
        localUrl: mapped,
        host: props.host,
        kind: "ssh",
      });
      props.onNotify?.(zh.nativeAutoForwardToast(remotePort, fwd.localPort), "success");
      return mapped;
    } finally {
      if (!disposed) setForwardBusy(false);
    }
  }

  async function createTab(initialUrl?: string) {
    const layout = viewportLayout();
    const expectedMode = engineMode();
    const expectedSession = currentSessionKey();
    try {
      const targetUrl =
        initialUrl && initialUrl !== "about:blank"
          ? await resolveNativeNavigationUrl(initialUrl)
          : initialUrl || "about:blank";
      if (
        disposed ||
        engineMode() !== expectedMode ||
        currentSessionKey() !== expectedSession
      ) {
        return;
      }
      const created = await browserInvoke<BrowserTabInfo>("browser_tab_create", {
        url: targetUrl,
        viewport: {
          width: layout.remoteWidth,
          height: layout.remoteHeight,
          dpr: layout.effectiveDpr,
          mobile: layout.mobile,
        },
        sessionKey: expectedSession,
      });
      if (
        disposed ||
        !created?.tabId ||
        engineMode() !== expectedMode ||
        currentSessionKey() !== expectedSession ||
        !isTabMatchingEngine(created.tabId, expectedMode) ||
        !doesTabBelongToSession(created, expectedSession)
      ) {
        return;
      }
      batch(() => {
        setTabs((prev) =>
          prev.some((t) => t.tabId === created.tabId) ? prev : [...prev, created],
        );
        setActiveTabId(created.tabId);
        if (!preserveLog()) {
          setConsoleEntries([]);
          setNetworkEntries([]);
          setUnreadErrors(0);
        }
      });
      lastNativeSyncKey = "";
      scheduleNativeBoundsSync();
    } catch (err) {
      if (!disposed) {
        props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
      }
    }
  }

  async function selectTab(tabId: string) {
    if (tabId === activeTabId()) return;
    batch(() => {
      setActiveTabId(tabId);
      setCaretRect(null);
      setCursor("default");
      setOverlays([]);
      setControlMode("idle");
      if (!preserveLog()) {
        setConsoleEntries([]);
        setNetworkEntries([]);
        setUnreadErrors(0);
      }
    });
    try {
      await browserInvoke("browser_tab_activate", { tabId });
      lastNativeSyncKey = "";
      scheduleNativeBoundsSync();
    } catch {
      // Ignore activate error
    }
  }

  async function closeTab(tabId: string) {
    const wasActive = activeTabId() === tabId;
    const remaining = tabs().filter((t) => t.tabId !== tabId);
    const nextActiveId = wasActive ? remaining[0]?.tabId ?? "" : activeTabId();
    batch(() => {
      setTabs(remaining);
      if (wasActive) {
        setActiveTabId(nextActiveId);
        setCaretRect(null);
        setCursor("default");
        setOverlays([]);
        setControlMode("idle");
        if (!preserveLog()) {
          setConsoleEntries([]);
          setNetworkEntries([]);
          setUnreadErrors(0);
        }
      }
    });
    if (wasActive && !nextActiveId && engineMode() === "native") {
      pushNativeBounds(null, false);
    }
    try {
      await browserInvoke("browser_tab_close", { tabId });
      lastNativeSyncKey = "";
      scheduleNativeBoundsSync();
    } catch {
      // Ignore close error
    }
  }

  async function navigate(action: "goto" | "back" | "forward" | "reload" | "hardReload" | "stop", url?: string) {
    let effectiveUrl = url;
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
      try {
        effectiveUrl = await resolveNativeNavigationUrl(info.normalized);
      } catch (err) {
        props.onNotify?.(zh.forwardFailedToast(String(err)), "error");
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
      await browserInvoke("browser_tab_navigate", {
        tabId,
        action,
        url: effectiveUrl ?? null,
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
      const res = await browserInvoke<{ body: string; truncated?: boolean }>("browser_network_body", {
        tabId,
        requestId,
      });
      if (!disposed && res && activeTabId() === tabId) {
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
    if (!tabId || !isTabMatchingEngine(tabId, "chrome")) return;
    void invoke("browser_input_mouse", { tabId, ...payload }).catch(() => {});
  }

  function handleInsertText(text: string) {
    const tabId = activeTabId();
    if (!tabId || !text || !isTabMatchingEngine(tabId, "chrome")) return;
    void invoke("browser_input_ime_insert", { tabId, text }).catch(() => {});
  }

  function handleDispatchKey(payload: BrowserDispatchedKeyPayload) {
    const tabId = activeTabId();
    if (!tabId || !isTabMatchingEngine(tabId, "chrome")) return;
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

  async function handleOpenNativeInspector() {
    const tabId = activeTabId();
    if (!tabId) return;
    try {
      await localInvoke("browser_native_open_devtools", { tabId });
    } catch (err) {
      props.onNotify?.(err instanceof Error ? err.message : String(err), "error");
    }
  }

  function renderNativeStage() {
    const framed = () => preset() !== "fit";
    return (
      <div
        ref={(el) => {
          nativeStageEl = el;
          scheduleNativeBoundsSync();
        }}
        class="brw-stage"
        classList={{ "is-framed": framed() }}
      >
        <Show
          when={Boolean(activeTabId())}
          fallback={
            <EmptyState
              icon={<Globe size={ICON_SIZE.lg} />}
              title={zh.emptyStageTitle}
              description={zh.nativeEmptyStageDesc}
              actions={
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void createTab("http://localhost:3000")}
                  >
                    {zh.quickOpenLocalhost}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void createTab("about:blank")}
                  >
                    {zh.openFirstTab}
                  </Button>
                </>
              }
            />
          }
        >
          <div
            class="brw-canvas-frame"
            classList={{
              "is-desktop-frame": preset() === "desktop",
              "is-mobile-frame": preset() === "mobile",
            }}
            style={
              framed()
                ? {
                    width: `${viewportLayout().displayCssWidth}px`,
                    height: `${viewportLayout().displayCssHeight}px`,
                  }
                : { width: "100%", height: "100%" }
            }
          >
            <div
              ref={(el) => {
                nativeHostEl = el;
                scheduleNativeBoundsSync();
              }}
              class="brw-native-host"
            >
              <Show when={nativeObstructed()}>
                <div class="brw-native-paused-note" role="status" aria-live="polite">
                  <Globe size={ICON_SIZE.lg} />
                  <p class="brw-native-paused-title">{zh.nativeHiddenByOverlayTitle}</p>
                  <p class="brw-native-paused-desc">{zh.nativeHiddenByOverlayDesc}</p>
                </div>
              </Show>
            </div>
          </div>
        </Show>
      </div>
    );
  }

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
          engineMode={engineMode()}
          nativeEngineLabel={engineStatus()?.nativeEngineLabel}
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
          onOpenNativeInspector={() => void handleOpenNativeInspector()}
          onOpenBrowserSettings={props.onOpenBrowserSettings}
          onToggleExpanded={props.onToggleExpanded}
          onToggleModal={() => setModalOpen((o) => !o)}
          onReturnFocusToCanvas={() => focusCanvasImeFn?.()}
        />

        <Show
          when={engineMode() === "native"}
          fallback={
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
          }
        >
          {renderNativeStage()}
        </Show>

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
        when={isWorkspaceReady()}
        fallback={
          <div class="brw-stage">
            <EmptyState
              icon={<Globe size={ICON_SIZE.lg} />}
              title={runtimeProbing() ? zh.chromeProbingTitle : zh.chromeMissingTitle}
              description={
                remoteHostName()
                  ? zh.chromeMissingDescRemote(remoteHostName()!)
                  : zh.chromeMissingDescLocal
              }
              actions={
                <>
                  <Button
                    variant="primary"
                    size="md"
                    onClick={props.onOpenBrowserSettings}
                  >
                    <SlidersHorizontal size={ICON_SIZE.sm} />
                    {zh.chromeMissingActionBtn}
                  </Button>
                  <Button
                    variant="secondary"
                    size="md"
                    loading={runtimeProbing()}
                    disabled={runtimeProbing()}
                    onClick={() => void refreshRuntimeStatus()}
                  >
                    <RefreshCw size={ICON_SIZE.sm} />
                    {zh.setupRecheckBtn}
                  </Button>
                </>
              }
            />
          </div>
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
