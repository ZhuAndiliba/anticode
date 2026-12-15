import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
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
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { createStore } from "solid-js/store";
import { terminal as terminalText } from "../locales/zh-CN";
import type { ParsedHostKeyError, TargetKind } from "../types";
import { parseHostKeyError } from "./HostKeyModal";
import "./terminal.css";

type TerminalEvent =
  | { type: "output"; data: string }
  | { type: "exit"; code?: number | null; reason?: string | null };

type TabStatus = "connecting" | "online" | "exited" | "error";

type TerminalTab = {
  localId: string;
  index: number;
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
};

type Props = {
  visible: boolean;
  host: string;
  hostLabel?: string;
  hostKind?: TargetKind;
  cwd: string;
  onCountChange?: (count: number) => void;
  onHostKeyPrompt?: (parsed: ParsedHostKeyError) => Promise<boolean>;
};

const XTERM_THEME = {
  background: "#161b26",
  foreground: "#e5eaf5",
  cursor: "#6d84ff",
  cursorAccent: "#161b26",
  selectionBackground: "#324472",
  black: "#1f2636",
  red: "#f28b82",
  green: "#7ee0a8",
  yellow: "#f3cb7a",
  blue: "#80a8ff",
  magenta: "#cfa1f5",
  cyan: "#76d7ea",
  white: "#dce3f0",
  brightBlack: "#6d7891",
  brightRed: "#f7a59e",
  brightGreen: "#a2ecc2",
  brightYellow: "#f8dc9d",
  brightBlue: "#a6c2ff",
  brightMagenta: "#e0bdf9",
  brightCyan: "#9ee5f3",
  brightWhite: "#f6f8fd",
};

function TargetIcon(props: { kind: TargetKind; size?: number }) {
  const size = () => props.size ?? 11;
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
  const mounted = new Map<string, MountedTerm>();
  let nextIndex = 1;

  const activeTab = createMemo(() => tabs.find((tab) => tab.localId === activeId()));
  const currentKind = (): TargetKind => props.hostKind ?? "ssh";
  const currentLabel = () => props.hostLabel || props.host;

  createEffect(() => {
    props.onCountChange?.(
      tabs.filter((tab) => tab.status === "online" || tab.status === "connecting").length,
    );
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

    const channel = new Channel<TerminalEvent>();
    channel.onmessage = (event) => {
      const current = mounted.get(localId);
      if (!current) return;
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
      if (!current) {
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
        if (!mounted.has(localId)) return;
        if (trusted) {
          await startSession(localId, host, cwd, retryCount + 1);
          return;
        }
        updateTab(localId, {
          status: "error",
          backendId: undefined,
          error: "已取消 SSH 主机指纹验证",
        });
        return;
      }
      updateTab(localId, { status: "error", backendId: undefined, error: String(error) });
    }
  }

  function mountViewport(el: HTMLDivElement, tab: TerminalTab) {
    const localId = tab.localId;
    const host = tab.host;
    const cwd = tab.cwd;
    const term = new XTerm({
      cursorBlink: true,
      fontSize: 12.5,
      lineHeight: 1.35,
      fontFamily:
        'ui-monospace, "JetBrains Mono", "Fira Code", SFMono-Regular, Menlo, Consolas, monospace',
      scrollback: 5000,
      theme: XTERM_THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    term.attachCustomKeyEventHandler((event) => {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === "`") {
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
      entry.term.dispose();
      if (entry.backendId) {
        void invoke("terminal_close", { id: entry.backendId }).catch(() => {});
      }
      mounted.delete(localId);
    });
  }

  async function closeTab(localId: string, event?: MouseEvent) {
    event?.stopPropagation();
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
                title={`${tab.hostLabel}${tab.cwd ? ` · ${tab.cwd}` : ""}`}
                onClick={() => setActiveId(tab.localId)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setActiveId(tab.localId);
                  }
                }}
              >
                <i
                  class={
                    tab.status === "online"
                      ? "online"
                      : tab.status === "connecting"
                        ? "connecting"
                        : "offline"
                  }
                />
                <span class="term-tab-name">
                  {terminalText.tabLabel(tab.index)} · {tab.hostLabel}
                </span>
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
              class="icon"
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
              title={`${tab().hostLabel}${tab().cwd ? ` · ${tab().cwd}` : ""}`}
            >
              <TargetIcon kind={tab().hostKind} size={11} />
              <span>
                {terminalText.emptyTitle(tab().hostKind)} · {tab().hostLabel}
                {tab().cwd ? `:${tab().cwd}` : ""}
              </span>
            </div>
            <div class="term-subbar-status">
              <i
                class={
                  tab().status === "online"
                    ? "online"
                    : tab().status === "connecting"
                      ? "connecting"
                      : "offline"
                }
              />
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
