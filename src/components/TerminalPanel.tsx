import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  Box,
  Eraser,
  Monitor,
  Plus,
  RotateCw,
  Server,
  Terminal as TerminalIcon,
  X,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { createStore } from "solid-js/store";
import { terminal as terminalText } from "../locales/zh-CN";
import { terminalFileLocations } from "../lib/paths";
import { matchesShortcutCombo } from "../lib/hotkeys";
import { buildXTermOptions, type EditorTerminalSettingsInput } from "../lib/editorTerminalSettings";
import { resolvedTheme } from "../theme";
import type { ParsedHostKeyError, TargetKind } from "../types";
import { parseHostKeyError } from "./HostKeyModal";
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
  resizeTimer?: ReturnType<typeof setTimeout>;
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
  terminalSettings?: EditorTerminalSettingsInput;
  closeActiveTabSeq?: number;
};

const XTERM_THEME_DARK: ITheme = {
  background: "#0f131b",
  foreground: "#e5eaf5",
  cursor: "#6b83ff",
  cursorAccent: "#0f131b",
  selectionBackground: "#2c3f6e",
  selectionForeground: "#f6f8fd",
  black: "#1c2333",
  red: "#f28b82",
  green: "#6ee2a0",
  yellow: "#f4ca72",
  blue: "#7aa2ff",
  magenta: "#cfa1f5",
  cyan: "#6ed7eb",
  white: "#dce3f0",
  brightBlack: "#69758f",
  brightRed: "#f7a59e",
  brightGreen: "#9aebbd",
  brightYellow: "#f8dc9d",
  brightBlue: "#a6c2ff",
  brightMagenta: "#e0bdf9",
  brightCyan: "#9ee5f3",
  brightWhite: "#f6f8fd",
};

const XTERM_THEME_LIGHT: ITheme = {
  background: "#f8f9fc",
  foreground: "#1e2433",
  cursor: "#4560f5",
  cursorAccent: "#f8f9fc",
  selectionBackground: "#d7e0ff",
  selectionForeground: "#181b25",
  black: "#1e2433",
  red: "#c93b32",
  green: "#197a4b",
  yellow: "#9e6508",
  blue: "#2f50e0",
  magenta: "#8b3ec9",
  cyan: "#0c7489",
  white: "#5a6378",
  brightBlack: "#6c758c",
  brightRed: "#de4f45",
  brightGreen: "#21945c",
  brightYellow: "#b8790f",
  brightBlue: "#4560f5",
  brightMagenta: "#a152e0",
  brightCyan: "#118ea6",
  brightWhite: "#181b25",
};

const getXtermTheme = (theme: "dark" | "light"): ITheme =>
  theme === "dark" ? XTERM_THEME_DARK : XTERM_THEME_LIGHT;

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
  const [editingTabId, setEditingTabId] = createSignal<string>("");
  const [editingTitle, setEditingTitle] = createSignal<string>("");
  const mounted = new Map<string, MountedTerm>();
  let nextIndex = 1;

  const activeTab = createMemo(() => tabs.find((tab) => tab.localId === activeId()));
  const xtermOptions = createMemo(() => buildXTermOptions(props.terminalSettings));
  const currentKind = (): TargetKind => props.hostKind ?? "ssh";
  const currentLabel = () => props.hostLabel || props.host;

  createEffect(() => {
    props.onCountChange?.(
      tabs.filter((tab) => tab.status === "online" || tab.status === "connecting").length,
    );
  });

  // Keep every mounted xterm instance synchronized with the resolved light/dark theme
  createEffect(() => {
    const nextTheme = getXtermTheme(resolvedTheme());
    for (const entry of mounted.values()) {
      entry.term.options.theme = nextTheme;
    }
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

  // Auto-open the first terminal when the 终端 tab is shown and a client is selected
  createEffect(() => {
    if (props.visible && props.host && tabs.length === 0) {
      createTab(props.host, currentLabel(), currentKind(), props.cwd);
    }
  });

  // Refit and focus the active terminal whenever the tab becomes visible or switches
  createEffect(() => {
    const isVisible = props.visible;
    const currentId = activeId();
    if (!isVisible || !currentId) return;
    requestAnimationFrame(() => {
      fitAndFocus(currentId, true);
    });
  });

  onCleanup(() => {
    for (const [localId, entry] of mounted.entries()) {
      clearTimeout(entry.resizeTimer);
      entry.observer.disconnect();
      entry.term.dispose();
      if (entry.backendId) {
        void invoke("terminal_close", { id: entry.backendId }).catch(() => {});
      }
      mounted.delete(localId);
    }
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
    setActiveId(localId);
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
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = (event) => {
      const current = mounted.get(localId);
      if (!current || current.session !== sessionToken) return;
      if (event.type === "output") {
        current.term.write(event.data);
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
    const term = new XTerm({
      cursorBlink: opts.cursorBlink,
      cursorStyle: opts.cursorStyle,
      fontSize: opts.fontSize,
      lineHeight: opts.lineHeight,
      fontFamily: opts.fontFamily,
      scrollback: opts.scrollback,
      theme: getXtermTheme(untrack(resolvedTheme)),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    const links = term.registerLinkProvider({
      provideLinks(y, callback) {
        const line = term.buffer.active.getLine(y - 1);
        if (!line || !props.onOpenLocation) return callback(undefined);
        const cellIndex: number[] = [];
        let text = "";
        for (let x = 0; x < line.length; x++) {
          const cell = line.getCell(x);
          if (!cell || cell.getWidth() === 0) continue;
          const chars = cell.getChars() || " ";
          text += chars;
          for (let i = 0; i < chars.length; i++) cellIndex.push(x + 1);
        }
        callback(terminalFileLocations(text).map((location) => ({
          range: { start: { x: cellIndex[location.start], y }, end: { x: cellIndex[location.end - 1], y } },
          text: location.text,
          activate(event) {
            if (!event.ctrlKey && !event.metaKey) return;
            event.preventDefault();
            props.onOpenLocation?.(host, cwd, location);
          },
        })));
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

    mounted.set(localId, { term, fit, observer });
    void startSession(localId, host, cwd);

    onCleanup(() => {
      const entry = mounted.get(localId);
      if (!entry) return;
      clearTimeout(entry.resizeTimer);
      entry.observer.disconnect();
      links.dispose();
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
    if (!untrack(() => props.visible)) return;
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

  return (
    <section class="term-panel" hidden={!props.visible} aria-label={terminalText.title}>
      <div class="term-header">
        <div class="term-tabs" role="tablist" aria-label={terminalText.title}>
          <For each={tabs}>
            {(tab) => (
              <div
                class="term-tab"
                classList={{ active: activeId() === tab.localId }}
                role="tab"
                tabIndex={0}
                aria-selected={activeId() === tab.localId}
                title={zh.title(tab.customTitle || defaultTabTitle(tab), tab.cwd ? ` - ${tab.cwd}` : "")}
                onClick={() => setActiveId(tab.localId)}
                onDblClick={(event) => startRename(tab, event)}
                onKeyDown={(event) => {
                  if (editingTabId() === tab.localId) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setActiveId(tab.localId);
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
                  <X size={11} />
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
              <Plus size={14} />
            </button>
          </Show>
        </div>

        <div class="term-actions">
          <Show when={activeTab()}>
            <button
              type="button"
              class="icon"
              title={terminalText.clear}
              aria-label={terminalText.clear}
              onClick={clearActive}
            >
              <Eraser size={13} />
            </button>
            <button
              type="button"
              class="icon"
              title={terminalText.reconnect}
              aria-label={terminalText.reconnect}
              onClick={() => void reconnectActive()}
            >
              <RotateCw size={13} />
            </button>
          </Show>
        </div>
      </div>

      <Show when={activeTab()}>
        {(tab) => (
          <div class="term-subbar">
            <div
              class="term-subbar-path"
              title={`${tab().hostLabel}${tab().cwd ? ` - ${tab().cwd}` : ""}`}
            >
              <TargetIcon kind={tab().hostKind} size={12} />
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
                <TerminalIcon size={22} />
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
                  <TerminalIcon size={14} />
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
                <RotateCw size={12} />
                {terminalText.reconnect}
              </button>
            </div>
          </Show>
        </Show>
      </div>
    </section>
  );
}
