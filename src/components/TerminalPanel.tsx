import { Channel, invoke, localInvoke } from "../lib/backend";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm, type IDisposable, type ILink, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  Box,
  Clock,
  Eraser,
  Loader2,
  Monitor,
  PanelRight,
  Plus,
  RotateCw,
  Server,
  Square,
  Terminal as TerminalIcon,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { backgroundTasksText as bgt, terminal as terminalText } from "../locales/zh-CN";
import {
  isBackgroundTaskFailed,
  isBackgroundTaskRunning,
  isCommandBackgroundTask,
  resolveTerminalTaskSelection,
  type SessionBackgroundTask,
} from "../lib/backgroundTasks";
import { extractLocalServerUrls, isLocalLoopbackUrl } from "../lib/browserLocalPorts";
import { terminalFileLocations } from "../lib/paths";
import { matchesShortcutCombo } from "../lib/hotkeys";
import { buildXTermOptions, type EditorTerminalSettingsInput } from "../lib/editorTerminalSettings";
import {
  buildXTermTheme,
  detectDocumentThemePolarity,
  observeRootThemeChanges,
  readHostThemeTokens,
  serializeThemeKey,
  type ThemePolarity,
} from "../lib/editorThemeSync";
import { resolvedTheme } from "../theme";
import type { ParsedHostKeyError, TargetKind } from "../types";
import { TerminalTaskLogView } from "./BackgroundTasksPopover";
import { parseHostKeyError } from "./HostKeyModal";
import { ICON_SIZE } from "./ui";
import "./terminal.css";
import { terminalPanelText as zh } from "../locales/zh-CN";

type TerminalEvent =
  | { type: "output"; data: string }
  | { type: "exit"; code?: number | null; reason?: string | null };

type TabStatus = "connecting" | "online" | "exited" | "error";

type TerminalTab = {
  localId: string;
  index: number;
  customTitle?: string;
  host: string;
  hostLabel: string;
  hostKind: TargetKind;
  cwd: string;
  status: TabStatus;
  backendId?: string;
  exitInfo?: string;
  error?: string;
};

type MountedTerm = {
  term: XTerm;
  fit: FitAddon;
  observer: ResizeObserver;
  disposables: IDisposable[];
  resizeTimer?: ReturnType<typeof setTimeout>;
  scanTimer?: ReturnType<typeof setTimeout>;
  pendingOutputBuf?: string;
  backendId?: string;
  // Bumped per startSession so a closed session's late events cannot clobber its successor.
  session?: number;
};

type Props = {
  visible: boolean;
  host: string;
  hostLabel?: string;
  hostKind?: TargetKind;
  cwd: string;
  onCountChange?: (count: number) => void;
  onHostKeyPrompt?: (parsed: ParsedHostKeyError) => Promise<boolean>;
  onOpenLocation?: (host: string, project: string, location: { path: string; startLine?: number; endLine?: number; column?: number }) => void;
  onDetectLocalServers?: (items: Array<{ url: string; port: number; label?: string }>) => void;
  onOpenInBrowser?: (url: string) => void;
  terminalSettings?: EditorTerminalSettingsInput;
  closeActiveTabSeq?: number;
  backgroundTasks?: readonly SessionBackgroundTask[];
  stoppingBackgroundTasks?: boolean;
  selectedTaskRequest?: { taskId?: string | null; nonce: number } | null;
  onJumpToMessage?: (messageIndex: number) => void;
  onStopBackgroundTasks?: () => void;
};

const TERMINAL_URL_RE = /https?:\/\/[^\s"'<>)\]]+/g;
const TERMINAL_URL_TRAILING_PUNCT_RE = /[.,;:!?]+$/;
const LOCAL_SERVER_SCAN_DEBOUNCE_MS = 120;
const LOCAL_SERVER_SCAN_MAX_BUF = 8192;
const LOCAL_SERVER_SCAN_TAIL_KEEP = 256;
const LOCAL_SERVER_DEDUP_WINDOW_MS = 1500;

function readTerminalLineCells(term: XTerm, y: number): { text: string; cellIndex: number[] } | null {
  const line = term.buffer.active.getLine(y - 1);
  if (!line) return null;
  const cellIndex: number[] = [];
  let text = "";
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars() || " ";
    text += chars;
    for (let i = 0; i < chars.length; i++) cellIndex.push(x + 1);
  }
  return { text, cellIndex };
}

function resolveLiveXtermTheme(modeHint?: ThemePolarity): ITheme {
  const mode = detectDocumentThemePolarity(modeHint);
  return buildXTermTheme(mode, readHostThemeTokens());
}

function TargetIcon(props: { kind: TargetKind; size?: number }) {
  const size = () => props.size ?? 12;
  return (
    <Show
      when={props.kind === "local"}
      fallback={
        <Show when={props.kind === "wsl"} fallback={<Server size={size()} />}>
          <Box size={size()} />
        </Show>
      }
    >
      <Monitor size={size()} />
    </Show>
  );
}

export function TerminalPanel(props: Props) {
  const [tabs, setTabs] = createStore<TerminalTab[]>([]);
  const [activeId, setActiveId] = createSignal<string>("");
  const [selectedTaskId, setSelectedTaskId] = createSignal<string | null>(null);
  const [taskSidebarOpen, setTaskSidebarOpen] = createSignal(true);
  const [editingTabId, setEditingTabId] = createSignal<string>("");
  const [editingTitle, setEditingTitle] = createSignal<string>("");
  const mounted = new Map<string, MountedTerm>();
  const recentDetectedServers = new Map<string, number>();
  let nextIndex = 1;
  let lastTaskReqNonce = 0;

  function flushLocalServerScan(localId: string) {
    const entry = mounted.get(localId);
    if (!entry) return;
    entry.scanTimer = undefined;
    const raw = entry.pendingOutputBuf ?? "";
    const lastBreak = Math.max(raw.lastIndexOf("\n"), raw.lastIndexOf("\r"));
    const tail = lastBreak >= 0 ? raw.slice(lastBreak + 1) : raw;
    entry.pendingOutputBuf =
      tail.length > LOCAL_SERVER_SCAN_TAIL_KEEP
        ? tail.slice(-LOCAL_SERVER_SCAN_TAIL_KEEP)
        : tail;
    if (!raw || !props.onDetectLocalServers) return;
    const found = extractLocalServerUrls(raw);
    if (found.length === 0) return;

    const now = Date.now();
    const fresh: Array<{ url: string; port: number; label?: string }> = [];
    for (const item of found) {
      const key = `${item.url}|${item.port}|${item.label ?? ""}`;
      const lastTs = recentDetectedServers.get(key);
      if (lastTs !== undefined && now - lastTs < LOCAL_SERVER_DEDUP_WINDOW_MS) {
        continue;
      }
      recentDetectedServers.set(key, now);
      fresh.push(item);
    }
    if (recentDetectedServers.size > 64) {
      for (const [k, ts] of recentDetectedServers.entries()) {
        if (now - ts >= LOCAL_SERVER_DEDUP_WINDOW_MS) {
          recentDetectedServers.delete(k);
        }
      }
    }
    if (fresh.length > 0) {
      props.onDetectLocalServers?.(fresh);
    }
  }

  function enqueueLocalServerScan(localId: string, chunk: string) {
    if (!props.onDetectLocalServers || !chunk) return;
    const entry = mounted.get(localId);
    if (!entry) return;
    const combined = (entry.pendingOutputBuf ?? "") + chunk;
    entry.pendingOutputBuf =
      combined.length > LOCAL_SERVER_SCAN_MAX_BUF
        ? combined.slice(-LOCAL_SERVER_SCAN_MAX_BUF)
        : combined;
    if (entry.scanTimer !== undefined) return;
    entry.scanTimer = setTimeout(() => {
      flushLocalServerScan(localId);
    }, LOCAL_SERVER_SCAN_DEBOUNCE_MS);
  }

  const activeTab = createMemo(() => tabs.find((tab) => tab.localId === activeId()));
  const xtermOptions = createMemo(() => buildXTermOptions(props.terminalSettings));
  const currentKind = (): TargetKind => props.hostKind ?? "ssh";
  const currentLabel = () => props.hostLabel || props.host;
  const tasks = () => props.backgroundTasks ?? [];
  const runningTasks = createMemo(() => tasks().filter((item) => isBackgroundTaskRunning(item.status)));
  const finishedTasks = createMemo(() => tasks().filter((item) => !isBackgroundTaskRunning(item.status)));
  const activeTask = createMemo(() => {
    const id = selectedTaskId();
    if (!id) return null;
    return tasks().find((item) => item.taskId === id) ?? null;
  });
  const showingTask = () => activeTask() !== null;

  // Respond to external "open background task in Terminal" requests
  createEffect(() => {
    const req = props.selectedTaskRequest;
    if (!req || req.nonce === lastTaskReqNonce) return;
    lastTaskReqNonce = req.nonce;
    const next = resolveTerminalTaskSelection(tasks(), untrack(selectedTaskId), req.taskId ?? null);
    setSelectedTaskId(next);
  });

  // Keep selectedTaskId aligned when switching conversations or when tasks disappear
  createEffect(() => {
    const currentList = tasks();
    const cur = untrack(selectedTaskId);
    if (!cur) return;
    const next = resolveTerminalTaskSelection(currentList, cur);
    if (next !== cur) {
      setSelectedTaskId(next);
    }
  });

  createEffect(() => {
    props.onCountChange?.(
      tabs.filter((tab) => tab.status === "online" || tab.status === "connecting").length,
    );
  });

  let lastAppliedThemeKey = "";

  function syncMountedThemes(modeHint?: ThemePolarity) {
    if (mounted.size === 0) return;
    const nextTheme = resolveLiveXtermTheme(modeHint);
    const nextKey = serializeThemeKey(nextTheme);
    if (nextKey === lastAppliedThemeKey) return;
    lastAppliedThemeKey = nextKey;
    for (const entry of mounted.values()) {
      entry.term.options.theme = nextTheme;
    }
  }

  // Keep every mounted xterm instance synchronized with the resolved light/dark theme
  createEffect(() => {
    const mode = resolvedTheme();
    const rafId = requestAnimationFrame(() => {
      syncMountedThemes(mode);
    });
    onCleanup(() => cancelAnimationFrame(rafId));
  });

  // React to live :root data-theme & inline style token changes (e.g. theme plugin presets / wallpaper swatches)
  const stopRootThemeObserver = observeRootThemeChanges(() => {
    syncMountedThemes(untrack(resolvedTheme));
  });
  onCleanup(() => {
    stopRootThemeObserver();
  });

  // Keep every mounted xterm instance synchronized with live terminal configuration
  createEffect(() => {
    const opts = xtermOptions();
    const rafIds: number[] = [];
    for (const [localId, entry] of mounted.entries()) {
      entry.term.options.fontFamily = opts.fontFamily;
      entry.term.options.fontSize = opts.fontSize;
      entry.term.options.lineHeight = opts.lineHeight;
      entry.term.options.cursorStyle = opts.cursorStyle;
      entry.term.options.cursorBlink = opts.cursorBlink;
      entry.term.options.scrollback = opts.scrollback;
      if (untrack(() => props.visible && activeId() === localId)) {
        rafIds.push(
          requestAnimationFrame(() => {
            if (untrack(() => props.visible && activeId() === localId)) {
              fitAndFocus(localId, false);
            }
          }),
        );
      }
    }
    if (rafIds.length > 0) {
      onCleanup(() => {
        for (const id of rafIds) cancelAnimationFrame(id);
      });
    }
  });

  // Auto-open the first terminal when the 终端 tab is shown (skip if inspecting a background task)
  createEffect(() => {
    if (props.visible && props.host && tabs.length === 0 && !selectedTaskId()) {
      createTab(props.host, currentLabel(), currentKind(), props.cwd);
    }
  });

  // Refit and focus the active terminal whenever the tab becomes visible or switches back from a task
  createEffect(() => {
    const isVisible = props.visible;
    const currentId = activeId();
    const isTaskView = showingTask();
    if (!isVisible || !currentId || isTaskView) return;
    requestAnimationFrame(() => {
      fitAndFocus(currentId, true);
    });
  });

  onCleanup(() => {
    for (const [localId, entry] of mounted.entries()) {
      clearTimeout(entry.resizeTimer);
      clearTimeout(entry.scanTimer);
      entry.observer.disconnect();
      for (const disposable of entry.disposables) {
        disposable.dispose();
      }
      entry.term.dispose();
      if (entry.backendId) {
        void invoke("terminal_close", { id: entry.backendId }).catch(() => {});
      }
      mounted.delete(localId);
    }
    recentDetectedServers.clear();
  });

  function updateTab(localId: string, patch: Partial<TerminalTab>) {
    setTabs((tab) => tab.localId === localId, patch);
  }

  function createTab(host: string, hostLabel: string, hostKind: TargetKind, cwd: string) {
    if (!host) return;
    const index = nextIndex++;
    const localId = `term-${index}-${Date.now()}`;
    const tab: TerminalTab = {
      localId,
      index,
      host,
      hostLabel,
      hostKind,
      cwd,
      status: "connecting",
    };
    setTabs(tabs.length, tab);
    setSelectedTaskId(null);
    setActiveId(localId);
  }

  function activateTerminalTab(localId: string) {
    setSelectedTaskId(null);
    setActiveId(localId);
  }

  function openTasksTab() {
    const list = tasks();
    if (list.length === 0) return;
    const next = resolveTerminalTaskSelection(list, selectedTaskId(), null);
    setSelectedTaskId(next);
  }

  function fitAndFocus(localId: string, focus = false) {
    const entry = mounted.get(localId);
    if (!entry) return;
    try {
      entry.fit.fit();
      if (entry.backendId && entry.term.cols > 0 && entry.term.rows > 0) {
        void invoke("terminal_resize", {
          id: entry.backendId,
          cols: entry.term.cols,
          rows: entry.term.rows,
        }).catch(() => {});
      }
      if (focus) entry.term.focus();
    } catch {
      // Container may not be visible yet
    }
  }

  async function startSession(localId: string, host: string, cwd: string, retryCount = 0) {
    const entry = mounted.get(localId);
    if (!entry) return;
    updateTab(localId, { status: "connecting", error: undefined, exitInfo: undefined });

    try {
      entry.fit.fit();
    } catch {
      // Fallback to default size
    }
    const cols = Math.max(entry.term.cols || 80, 20);
    const rows = Math.max(entry.term.rows || 24, 6);

    const sessionToken = (entry.session ?? 0) + 1;
    entry.session = sessionToken;
    clearTimeout(entry.scanTimer);
    entry.scanTimer = undefined;
    entry.pendingOutputBuf = undefined;
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = (event) => {
      const current = mounted.get(localId);
      if (!current || current.session !== sessionToken) return;
      if (event.type === "output") {
        current.term.write(event.data);
        enqueueLocalServerScan(localId, event.data);
      } else if (event.type === "exit") {
        current.backendId = undefined;
        const exitInfo = event.reason
          ? terminalText.exitedWithReason(event.reason)
          : typeof event.code === "number"
            ? terminalText.exitedWithCode(event.code)
            : terminalText.disconnected;
        updateTab(localId, { status: "exited", backendId: undefined, exitInfo });
      }
    };

    try {
      const backendId = await invoke<string>("terminal_open", {
        host,
        cwd: cwd || null,
        cols,
        rows,
        onEvent: channel,
      });
      const current = mounted.get(localId);
      if (!current || current.session !== sessionToken) {
        void invoke("terminal_close", { id: backendId }).catch(() => {});
        return;
      }
      current.backendId = backendId;
      updateTab(localId, { status: "online", backendId, error: undefined });
      requestAnimationFrame(() => fitAndFocus(localId, props.visible && activeId() === localId));
    } catch (error) {
      const parsed = parseHostKeyError(error);
      if (parsed && props.onHostKeyPrompt && retryCount < 2) {
        const trusted = await props.onHostKeyPrompt(parsed);
        if (mounted.get(localId)?.session !== sessionToken) return;
        if (trusted) {
          await startSession(localId, host, cwd, retryCount + 1);
          return;
        }
        updateTab(localId, {
          status: "error",
          backendId: undefined,
          error: zh.startSessionError,
        });
        return;
      }
      if (mounted.get(localId)?.session !== sessionToken) return;
      updateTab(localId, { status: "error", backendId: undefined, error: String(error) });
    }
  }

  function mountViewport(el: HTMLDivElement, tab: TerminalTab) {
    const localId = tab.localId;
    const host = tab.host;
    const cwd = tab.cwd;
    const opts = untrack(xtermOptions);
    const initialTheme = resolveLiveXtermTheme(untrack(resolvedTheme));
    lastAppliedThemeKey = serializeThemeKey(initialTheme);
    const term = new XTerm({
      cursorBlink: opts.cursorBlink,
      cursorStyle: opts.cursorStyle,
      fontSize: opts.fontSize,
      lineHeight: opts.lineHeight,
      fontFamily: opts.fontFamily,
      scrollback: opts.scrollback,
      theme: initialTheme,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    const links = term.registerLinkProvider({
      provideLinks(y, callback) {
        if (!props.onOpenLocation) return callback(undefined);
        const lineData = readTerminalLineCells(term, y);
        if (!lineData) return callback(undefined);
        const { text, cellIndex } = lineData;
        const found = terminalFileLocations(text).map((location) => ({
          range: { start: { x: cellIndex[location.start], y }, end: { x: cellIndex[location.end - 1], y } },
          text: location.text,
          activate(event: MouseEvent) {
            if (!event.ctrlKey && !event.metaKey) return;
            event.preventDefault();
            props.onOpenLocation?.(host, cwd, location);
          },
        }));
        callback(found.length > 0 ? found : undefined);
      },
    });

    const urlLinks = term.registerLinkProvider({
      provideLinks(y, callback) {
        const lineData = readTerminalLineCells(term, y);
        if (!lineData) return callback(undefined);
        const { text, cellIndex } = lineData;
        const found: ILink[] = [];
        TERMINAL_URL_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = TERMINAL_URL_RE.exec(text)) !== null) {
          const url = match[0].replace(TERMINAL_URL_TRAILING_PUNCT_RE, "");
          if (!url) continue;
          const startX = cellIndex[match.index];
          const endX = cellIndex[match.index + url.length - 1];
          if (!startX || !endX) continue;
          found.push({
            range: { start: { x: startX, y }, end: { x: endX, y } },
            text: url,
            activate(event) {
              event.preventDefault();
              if (
                isLocalLoopbackUrl(url) &&
                !event.metaKey &&
                !event.ctrlKey &&
                props.onOpenInBrowser
              ) {
                props.onOpenInBrowser(url);
              } else {
                void localInvoke("open_external_url", { url }).catch(() => {});
              }
            },
          });
        }
        callback(found.length > 0 ? found : undefined);
      },
    });

    term.attachCustomKeyEventHandler((event) => {
      if (matchesShortcutCombo(event, "Ctrl+`")) {
        return false;
      }
      if (
        event.type === "keydown" &&
        event.ctrlKey &&
        event.shiftKey &&
        event.key.toLowerCase() === "c"
      ) {
        const selection = term.getSelection();
        if (selection) void navigator.clipboard?.writeText(selection);
        return false;
      }
      if (
        event.type === "keydown" &&
        event.ctrlKey &&
        event.shiftKey &&
        event.key.toLowerCase() === "v"
      ) {
        void navigator.clipboard?.readText().then((text) => {
          const entry = mounted.get(localId);
          if (text && entry?.backendId) {
            void invoke("terminal_write", { id: entry.backendId, data: text }).catch(() => {});
          }
        });
        return false;
      }
      return true;
    });

    term.onData((data) => {
      const entry = mounted.get(localId);
      if (!entry?.backendId) return;
      void invoke("terminal_write", { id: entry.backendId, data }).catch(() => {});
    });

    const observer = new ResizeObserver(() => {
      const entry = mounted.get(localId);
      if (!entry) return;
      clearTimeout(entry.resizeTimer);
      entry.resizeTimer = setTimeout(() => {
        if (props.visible && activeId() === localId) {
          fitAndFocus(localId, false);
        }
      }, 45);
    });
    observer.observe(el);

    mounted.set(localId, { term, fit, observer, disposables: [links, urlLinks] });
    void startSession(localId, host, cwd);

    onCleanup(() => {
      const entry = mounted.get(localId);
      if (!entry) return;
      clearTimeout(entry.resizeTimer);
      clearTimeout(entry.scanTimer);
      entry.observer.disconnect();
      for (const disposable of entry.disposables) {
        disposable.dispose();
      }
      entry.term.dispose();
      if (entry.backendId) {
        void invoke("terminal_close", { id: entry.backendId }).catch(() => {});
      }
      mounted.delete(localId);
    });
  }

  async function closeTab(localId: string, event?: MouseEvent) {
    event?.stopPropagation();
    if (editingTabId() === localId) {
      setEditingTabId("");
      setEditingTitle("");
    }
    const entry = mounted.get(localId);
    if (entry?.backendId) {
      const id = entry.backendId;
      entry.backendId = undefined;
      void invoke("terminal_close", { id }).catch(() => {});
    }
    const idx = tabs.findIndex((tab) => tab.localId === localId);
    const next = tabs.filter((tab) => tab.localId !== localId);
    setTabs(next);
    if (activeId() === localId) {
      const fallback = next[Math.min(idx, next.length - 1)]?.localId ?? "";
      setActiveId(fallback);
    }
  }

  let lastCloseTabSeq = untrack(() => props.closeActiveTabSeq ?? 0);
  createEffect(() => {
    const seq = props.closeActiveTabSeq ?? 0;
    if (seq === lastCloseTabSeq) return;
    lastCloseTabSeq = seq;
    if (!untrack(() => props.visible) || untrack(showingTask)) return;
    const id = untrack(activeId);
    if (id) void closeTab(id);
  });

  function defaultTabTitle(tab: TerminalTab): string {
    return `${terminalText.tabLabel(tab.index)} (${tab.hostLabel})`;
  }

  function startRename(tab: TerminalTab, event?: MouseEvent) {
    event?.stopPropagation();
    setActiveId(tab.localId);
    setEditingTabId(tab.localId);
    setEditingTitle(tab.customTitle ?? defaultTabTitle(tab));
  }

  function commitRename(localId: string) {
    if (editingTabId() !== localId) return;
    const trimmed = editingTitle().trim();
    const tab = tabs.find((item) => item.localId === localId);
    const defaultTitle = tab ? defaultTabTitle(tab) : "";
    updateTab(localId, {
      customTitle: trimmed && trimmed !== defaultTitle ? trimmed : undefined,
    });
    setEditingTabId("");
    setEditingTitle("");
  }

  function cancelRename() {
    setEditingTabId("");
    setEditingTitle("");
  }

  function clearActive() {
    const current = mounted.get(activeId());
    if (current) {
      current.term.clear();
      current.term.focus();
    }
  }

  async function reconnectActive() {
    const tab = activeTab();
    if (!tab) return;
    const entry = mounted.get(tab.localId);
    if (!entry) return;
    if (entry.backendId) {
      const id = entry.backendId;
      entry.backendId = undefined;
      await invoke("terminal_close", { id }).catch(() => {});
    }
    entry.term.writeln("");
    await startSession(tab.localId, tab.host, tab.cwd);
  }

  const statusText = (status: TabStatus) => {
    if (status === "online") return terminalText.connected;
    if (status === "connecting") return terminalText.connecting;
    if (status === "error") return terminalText.error;
    return terminalText.exited;
  };

  const dotStatus = (status: TabStatus) =>
    status === "online" ? "online" : status === "connecting" ? "connecting" : "offline";

  function renderTaskDot(task: SessionBackgroundTask) {
    const running = isBackgroundTaskRunning(task.status);
    const failed = isBackgroundTaskFailed(task);
    return (
      <span
        class="bgt-item-dot"
        classList={{
          "is-running": running,
          "is-done": task.status === "done" && !failed,
          "is-failed": failed,
          "is-canceled": task.status === "canceled",
        }}
        aria-hidden="true"
      />
    );
  }

  return (
    <section
      class="term-panel"
      classList={{ "has-tasks": tasks().length > 0 }}
      hidden={!props.visible}
      aria-label={terminalText.title}
    >
      <div class="term-header">
        <div class="term-tabs" role="tablist" aria-label={terminalText.title}>
          <For each={tabs}>
            {(tab) => (
              <div
                class="term-tab"
                classList={{ active: !showingTask() && activeId() === tab.localId }}
                role="tab"
                tabIndex={0}
                aria-selected={!showingTask() && activeId() === tab.localId}
                title={zh.title(tab.customTitle || defaultTabTitle(tab), tab.cwd ? ` - ${tab.cwd}` : "")}
                onClick={() => activateTerminalTab(tab.localId)}
                onDblClick={(event) => startRename(tab, event)}
                onKeyDown={(event) => {
                  if (editingTabId() === tab.localId) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    activateTerminalTab(tab.localId);
                  }
                }}
              >
                <span class={"status-dot " + dotStatus(tab.status)} />
                <Show
                  when={editingTabId() === tab.localId}
                  fallback={
                    <span class="term-tab-name" onDblClick={(event) => startRename(tab, event)}>
                      {tab.customTitle || defaultTabTitle(tab)}
                    </span>
                  }
                >
                  <input
                    type="text"
                    aria-label={zh.ariaLabel}
                    value={editingTitle()}
                    style={{
                      width: "108px",
                      height: "20px",
                      padding: "0 5px",
                      "font-size": "var(--text-xs)",
                      "border-radius": "var(--radius-xs)",
                      border: "1px solid var(--border-focus)",
                      background: "var(--bg-input)",
                      color: "var(--text-primary)",
                    }}
                    ref={(el) => {
                      requestAnimationFrame(() => {
                        el.focus();
                        el.select();
                      });
                    }}
                    onClick={(event) => event.stopPropagation()}
                    onDblClick={(event) => event.stopPropagation()}
                    onInput={(event) => setEditingTitle(event.currentTarget.value)}
                    onBlur={() => commitRename(tab.localId)}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitRename(tab.localId);
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        cancelRename();
                      }
                    }}
                  />
                </Show>
                <button
                  type="button"
                  class="term-tab-close"
                  title={terminalText.closeTab}
                  aria-label={terminalText.closeTab}
                  onClick={(event) => void closeTab(tab.localId, event)}
                >
                  <X size={ICON_SIZE.xs} />
                </button>
              </div>
            )}
          </For>
          <Show when={props.host}>
            <button
              type="button"
              class="icon term-add-btn"
              title={terminalText.newTab}
              aria-label={terminalText.newTab}
              onClick={() => createTab(props.host, currentLabel(), currentKind(), props.cwd)}
            >
              <Plus size={ICON_SIZE.sm} />
            </button>
          </Show>
          <Show when={tasks().length > 0}>
            <span class="term-tabs-divider" aria-hidden="true" />
            <button
              type="button"
              class="term-tab term-tasks-tab"
              classList={{
                active: showingTask(),
                "has-running": runningTasks().length > 0,
              }}
              role="tab"
              aria-selected={showingTask()}
              title={bgt.terminalTabTitle(runningTasks().length, tasks().length)}
              onClick={openTasksTab}
            >
              <Show
                when={runningTasks().length > 0}
                fallback={<TerminalIcon size={ICON_SIZE.xs} aria-hidden="true" />}
              >
                <span class="bgt-status-ring" aria-hidden="true" />
              </Show>
              <span class="term-tab-name">{bgt.terminalTabLabel}</span>
              <span class="term-tab-badge">
                {runningTasks().length > 0 ? runningTasks().length : tasks().length}
              </span>
            </button>
          </Show>
        </div>

        <div class="term-actions">
          <Show when={!showingTask() && activeTab()}>
            <button
              type="button"
              class="icon"
              title={terminalText.clear}
              aria-label={terminalText.clear}
              onClick={clearActive}
            >
              <Eraser size={ICON_SIZE.sm} />
            </button>
            <button
              type="button"
              class="icon"
              title={terminalText.reconnect}
              aria-label={terminalText.reconnect}
              onClick={() => void reconnectActive()}
            >
              <RotateCw size={ICON_SIZE.sm} />
            </button>
          </Show>
          <Show when={tasks().length > 0}>
            <button
              type="button"
              class="icon term-sidebar-toggle"
              classList={{ active: taskSidebarOpen() }}
              title={bgt.toggleTaskSidebar}
              aria-label={bgt.toggleTaskSidebar}
              onClick={() => setTaskSidebarOpen((prev) => !prev)}
            >
              <PanelRight size={ICON_SIZE.sm} />
            </button>
          </Show>
        </div>
      </div>

      <div class="term-workspace">
        <div class="term-main">
          <Show when={showingTask() && tasks().length > 1}>
            <div class="term-task-strip" role="listbox" aria-label={bgt.terminalGroupTasks}>
              <For each={tasks()}>
                {(task) => (
                  <button
                    type="button"
                    role="option"
                    class="term-task-chip"
                    classList={{ active: selectedTaskId() === task.taskId }}
                    aria-selected={selectedTaskId() === task.taskId}
                    title={task.command?.trim() || task.title}
                    onClick={() => setSelectedTaskId(task.taskId)}
                  >
                    {renderTaskDot(task)}
                    <span class="term-task-chip-title">{task.title}</span>
                    <Show when={task.duration}>
                      {(dur) => <span class="term-task-chip-dur">{dur()}</span>}
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </Show>

          <Show when={activeTask()}>
            {(task) => (
              <TerminalTaskLogView
                visible={props.visible}
                host={props.host}
                task={task()}
                runningCount={runningTasks().length}
                stopping={props.stoppingBackgroundTasks}
                terminalSettings={props.terminalSettings}
                onJumpToMessage={props.onJumpToMessage}
                onStopAll={props.onStopBackgroundTasks}
              />
            )}
          </Show>

          <div class="term-shell-host" classList={{ "is-hidden": showingTask() }}>
            <Show when={activeTab()}>
              {(tab) => (
                <div class="term-subbar">
                  <div
                    class="term-subbar-path"
                    title={`${tab().hostLabel}${tab().cwd ? ` - ${tab().cwd}` : ""}`}
                  >
                    <TargetIcon kind={tab().hostKind} size={ICON_SIZE.xs} />
                    <span class="term-subbar-host">
                      {terminalText.emptyTitle(tab().hostKind)} ({tab().hostLabel})
                    </span>
                    <Show when={tab().cwd}>
                      <span class="term-path-badge">{tab().cwd}</span>
                    </Show>
                  </div>
                  <div class="term-subbar-status">
                    <span class={"status-dot " + dotStatus(tab().status)} />
                    <span>{statusText(tab().status)}</span>
                  </div>
                </div>
              )}
            </Show>

            <div class="term-body" classList={{ empty: tabs.length === 0 }}>
              <Show
                when={tabs.length > 0}
                fallback={
                  <div class="term-empty">
                    <div class="emblem">
                      <TerminalIcon size={ICON_SIZE.lg} />
                    </div>
                    <h3>{props.host ? terminalText.emptyTitle(currentKind()) : terminalText.noHostTitle}</h3>
                    <p>
                      {props.host
                        ? terminalText.emptyDesc(currentLabel(), currentKind(), props.cwd || undefined)
                        : terminalText.noHostDesc}
                    </p>
                    <Show when={props.host}>
                      <button
                        type="button"
                        class="primary"
                        onClick={() => createTab(props.host, currentLabel(), currentKind(), props.cwd)}
                      >
                        <TerminalIcon size={ICON_SIZE.sm} />
                        {terminalText.openFirst(currentKind())}
                      </button>
                    </Show>
                  </div>
                }
              >
                <For each={tabs}>
                  {(tab) => (
                    <div
                      class="term-viewport"
                      classList={{ inactive: activeId() !== tab.localId }}
                      ref={(el) => mountViewport(el, tab)}
                      onClick={() => mounted.get(tab.localId)?.term.focus()}
                    />
                  )}
                </For>

                <Show when={activeTab()?.status === "exited" || activeTab()?.status === "error"}>
                  <div
                    class="term-banner"
                    classList={{ error: activeTab()?.status === "error" }}
                    role={activeTab()?.status === "error" ? "alert" : "status"}
                  >
                    <span>
                      {activeTab()?.error ?? activeTab()?.exitInfo ?? terminalText.disconnected}
                    </span>
                    <button type="button" class="secondary" onClick={() => void reconnectActive()}>
                      <RotateCw size={ICON_SIZE.xs} />
                      {terminalText.reconnect}
                    </button>
                  </div>
                </Show>
              </Show>
            </div>
          </div>
        </div>

        <Show when={tasks().length > 0 && taskSidebarOpen()}>
          <aside class="term-side-list" aria-label={bgt.terminalGroupTasks}>
            <div class="term-side-group">
              <div class="term-side-group-head">
                <span>{bgt.terminalGroupTerminals}</span>
                <div class="term-side-group-tools">
                  <Show when={tabs.length > 0}>
                    <span class="term-side-count">{tabs.length}</span>
                  </Show>
                  <Show when={props.host}>
                    <button
                      type="button"
                      class="term-side-add"
                      title={terminalText.newTab}
                      aria-label={terminalText.newTab}
                      onClick={() => createTab(props.host, currentLabel(), currentKind(), props.cwd)}
                    >
                      <Plus size={ICON_SIZE.xs} />
                    </button>
                  </Show>
                </div>
              </div>
              <For each={tabs}>
                {(tab) => (
                  <button
                    type="button"
                    class="term-side-row"
                    classList={{ active: !showingTask() && activeId() === tab.localId }}
                    title={tab.customTitle || defaultTabTitle(tab)}
                    onClick={() => activateTerminalTab(tab.localId)}
                  >
                    <span class={"status-dot " + dotStatus(tab.status)} />
                    <span class="term-side-row-title">{tab.customTitle || defaultTabTitle(tab)}</span>
                  </button>
                )}
              </For>
            </div>

            <div class="term-side-group">
              <div class="term-side-group-head">
                <span>{bgt.terminalGroupTasks}</span>
                <div class="term-side-group-tools">
                  <span class="term-side-count">{tasks().length}</span>
                  <Show when={runningTasks().length > 0 && props.onStopBackgroundTasks}>
                    <button
                      type="button"
                      class="term-side-add term-side-stop"
                      disabled={Boolean(props.stoppingBackgroundTasks)}
                      title={
                        props.stoppingBackgroundTasks
                          ? bgt.stoppingLabel
                          : runningTasks().length > 1
                            ? bgt.stopAllTooltip(runningTasks().length)
                            : bgt.stopSingleTooltip
                      }
                      aria-label={
                        props.stoppingBackgroundTasks
                          ? bgt.stoppingLabel
                          : runningTasks().length > 1
                            ? bgt.stopAllTooltip(runningTasks().length)
                            : bgt.stopSingleTooltip
                      }
                      onClick={() => props.onStopBackgroundTasks?.()}
                    >
                      <Show
                        when={!props.stoppingBackgroundTasks}
                        fallback={<Loader2 size={ICON_SIZE.xs} class="spin" />}
                      >
                        <Square size={ICON_SIZE.xs} />
                      </Show>
                    </button>
                  </Show>
                </div>
              </div>
              <Show when={runningTasks().length > 0}>
                <div class="term-side-subhead">{bgt.groupRunning}</div>
                <For each={runningTasks()}>
                  {(task) => (
                    <button
                      type="button"
                      class="term-side-row"
                      classList={{ active: selectedTaskId() === task.taskId }}
                      title={task.command?.trim() || task.title}
                      onClick={() => setSelectedTaskId(task.taskId)}
                    >
                      {renderTaskDot(task)}
                      <span class="term-side-row-icon" aria-hidden="true">
                        <Show when={isCommandBackgroundTask(task)} fallback={<Clock size={ICON_SIZE.xs} />}>
                          <TerminalIcon size={ICON_SIZE.xs} />
                        </Show>
                      </span>
                      <span class="term-side-row-title">{task.title}</span>
                      <Show when={task.duration}>
                        {(dur) => <span class="term-side-row-meta">{dur()}</span>}
                      </Show>
                    </button>
                  )}
                </For>
              </Show>
              <Show when={finishedTasks().length > 0}>
                <div class="term-side-subhead">{bgt.groupFinished}</div>
                <For each={finishedTasks()}>
                  {(task) => (
                    <button
                      type="button"
                      class="term-side-row"
                      classList={{ active: selectedTaskId() === task.taskId }}
                      title={task.command?.trim() || task.title}
                      onClick={() => setSelectedTaskId(task.taskId)}
                    >
                      {renderTaskDot(task)}
                      <span class="term-side-row-icon" aria-hidden="true">
                        <Show when={isCommandBackgroundTask(task)} fallback={<Clock size={ICON_SIZE.xs} />}>
                          <TerminalIcon size={ICON_SIZE.xs} />
                        </Show>
                      </span>
                      <span class="term-side-row-title">{task.title}</span>
                      <Show when={task.duration}>
                        {(dur) => <span class="term-side-row-meta">{dur()}</span>}
                      </Show>
                    </button>
                  )}
                </For>
              </Show>
            </div>
          </aside>
        </Show>
      </div>
    </section>
  );
}
