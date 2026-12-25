import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock,
  Copy,
  CornerUpLeft,
  Loader2,
  RefreshCw,
  Square,
  Terminal,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { invoke } from "../lib/backend";
import {
  compactTaskCommandPreview,
  isBackgroundTaskFailed,
  isBackgroundTaskRunning,
  isCommandBackgroundTask,
  type SessionBackgroundTask,
} from "../lib/backgroundTasks";
import { copyText } from "../lib/clipboard";
import type { EditorTerminalSettingsInput } from "../lib/editorTerminalSettings";
import { backgroundTasksText as t } from "../locales/zh-CN";
import { formatBytes } from "../types";
import { Badge, ICON_SIZE } from "./ui";
import "./BackgroundTasksPopover.css";

type TaskLogTail = {
  content: string;
  truncated: boolean;
  sizeBytes: number;
  exists: boolean;
};

const DEFAULT_LOG_MAX_BYTES = 32_768;

function statusLabel(task: SessionBackgroundTask): string {
  if (isBackgroundTaskRunning(task.status)) return t.statusRunning;
  if (isBackgroundTaskFailed(task)) return t.statusFailed;
  if (task.status === "canceled") return t.statusCanceled;
  if (task.status === "done") return t.statusDone;
  return task.status;
}

function statusBadgeTone(task: SessionBackgroundTask): "accent" | "success" | "danger" | "muted" {
  if (isBackgroundTaskRunning(task.status)) return "accent";
  if (isBackgroundTaskFailed(task)) return "danger";
  if (task.status === "done") return "success";
  return "muted";
}

export type BackgroundTasksPillProps = {
  totalCount: number;
  runningCount: number;
  tooltip?: string;
  onClick: () => void;
};

export function BackgroundTasksPill(props: BackgroundTasksPillProps) {
  const hasRunning = () => props.runningCount > 0;
  return (
    <Show when={props.totalCount > 0}>
      <button
        type="button"
        class="bgt-header-pill"
        classList={{ "is-running": hasRunning() }}
        title={
          props.tooltip ||
          (hasRunning()
            ? t.pillTitleRunning(props.runningCount)
            : t.pillTitleHistory(props.totalCount))
        }
        onClick={props.onClick}
      >
        <Show
          when={hasRunning()}
          fallback={<Terminal size={ICON_SIZE.xs} class="bgt-pill-icon" aria-hidden="true" />}
        >
          <span class="bgt-status-ring" aria-hidden="true" />
        </Show>
        <span>
          {hasRunning() ? t.pillRunning(props.runningCount) : t.pillHistory(props.totalCount)}
        </span>
      </button>
    </Show>
  );
}

export type BackgroundTasksStatusBarProps = {
  runningTasks: readonly SessionBackgroundTask[];
  stopping?: boolean;
  onOpen: (taskId?: string) => void;
  onStopAll?: () => void;
};

export function BackgroundTasksStatusBar(props: BackgroundTasksStatusBarProps) {
  const [expanded, setExpanded] = createSignal(true);
  const showHeader = () => props.runningTasks.length > 1;
  const showRows = () => props.runningTasks.length > 0 && (!showHeader() || expanded());
  const isSinglePill = () => props.runningTasks.length === 1;

  return (
    <Show when={props.runningTasks.length > 0}>
      <div
        class="bgt-dock-strip"
        classList={{ "is-pill": isSinglePill() }}
        role="status"
        aria-label={t.stripTasksRunning(props.runningTasks.length)}
      >
        <Show when={showHeader()}>
          <div class="bgt-dock-row-wrap bgt-dock-header-wrap">
            <button
              type="button"
              class="bgt-dock-row bgt-dock-header"
              aria-expanded={expanded()}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <ChevronRight
                size={ICON_SIZE.sm}
                class="bgt-dock-chevron"
                classList={{ "is-open": expanded() }}
                aria-hidden="true"
              />
              <span class="bgt-status-ring" aria-hidden="true" />
              <span class="bgt-dock-title">{t.stripTasksRunning(props.runningTasks.length)}</span>
            </button>
            <Show when={props.onStopAll}>
              <button
                type="button"
                class="bgt-dock-stop-pill"
                disabled={Boolean(props.stopping)}
                title={t.stopAllTooltip(props.runningTasks.length)}
                onClick={() => props.onStopAll?.()}
              >
                <Show
                  when={!props.stopping}
                  fallback={<Loader2 size={ICON_SIZE.xs} class="spin" aria-hidden="true" />}
                >
                  <Square size={ICON_SIZE.xs} aria-hidden="true" />
                </Show>
                <span>{props.stopping ? t.stoppingLabel : t.stopAllBtn}</span>
              </button>
            </Show>
          </div>
        </Show>

        <Show when={showRows()}>
          <div
            class="bgt-dock-list"
            classList={{ "is-scrollable": props.runningTasks.length > 4 }}
          >
            <For each={props.runningTasks}>
              {(task) => {
                const isCmd = () => isCommandBackgroundTask(task);
                const cmdPreview = () => compactTaskCommandPreview(task.command, 72);
                const primaryText = () =>
                  task.title?.trim() || cmdPreview() || t.terminalTabLabel;
                const secondaryDetail = () => {
                  const preview = cmdPreview();
                  if (!preview || preview === primaryText()) return "";
                  return preview;
                };
                const isMonoTitle = () =>
                  isCmd() && (!secondaryDetail() || primaryText() === cmdPreview());

                return (
                  <div class="bgt-dock-row-wrap">
                    <button
                      type="button"
                      class="bgt-dock-row"
                      title={t.stripRowTitle(task.command?.trim() || primaryText())}
                      onClick={() => props.onOpen(task.taskId)}
                    >
                      <span class="bgt-dock-kind-icon" aria-hidden="true">
                        <Show when={isCmd()} fallback={<Clock size={ICON_SIZE.sm} />}>
                          <Terminal size={ICON_SIZE.sm} />
                        </Show>
                      </span>
                      <span class="bgt-dock-main">
                        <span
                          class="bgt-dock-title"
                          classList={{ "is-mono": isMonoTitle() }}
                        >
                          {primaryText()}
                        </span>
                        <Show when={secondaryDetail()}>
                          {(detail) => (
                            <span class="bgt-dock-detail">· {detail()}</span>
                          )}
                        </Show>
                      </span>
                      <span class="bgt-dock-meta">
                        <span class="bgt-status-ring" aria-hidden="true" />
                        <span>{task.duration || t.statusRunning}</span>
                        <ArrowUpRight
                          size={ICON_SIZE.xs}
                          class="bgt-dock-open-icon"
                          aria-hidden="true"
                        />
                      </span>
                    </button>
                    <Show when={isSinglePill() && props.onStopAll}>
                      <button
                        type="button"
                        class="bgt-dock-stop-icon"
                        disabled={Boolean(props.stopping)}
                        title={props.stopping ? t.stoppingLabel : t.stopSingleTooltip}
                        aria-label={props.stopping ? t.stoppingLabel : t.stopSingleTooltip}
                        onClick={() => props.onStopAll?.()}
                      >
                        <Show
                          when={!props.stopping}
                          fallback={<Loader2 size={ICON_SIZE.xs} class="spin" aria-hidden="true" />}
                        >
                          <Square size={ICON_SIZE.xs} aria-hidden="true" />
                        </Show>
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  );
}

export type TerminalTaskLogViewProps = {
  visible: boolean;
  host: string;
  task: SessionBackgroundTask;
  runningCount?: number;
  stopping?: boolean;
  terminalSettings?: EditorTerminalSettingsInput;
  onJumpToMessage?: (messageIndex: number) => void;
  onStopAll?: () => void;
};

export function TerminalTaskLogView(props: TerminalTaskLogViewProps) {
  const [autoRefresh, setAutoRefresh] = createSignal(true);
  const [tail, setTail] = createSignal<TaskLogTail | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [lastUpdated, setLastUpdated] = createSignal<string>("");
  const [copied, setCopied] = createSignal(false);
  const [cmdExpanded, setCmdExpanded] = createSignal(false);
  let logPreRef: HTMLPreElement | undefined;
  let stickToBottom = true;
  let fetchSeq = 0;

  const isRunning = () => isBackgroundTaskRunning(props.task.status);
  const isFailed = () => isBackgroundTaskFailed(props.task);
  const canTailDisk = () => Boolean(props.host && props.task.logPath);

  async function fetchLogTail(task: SessionBackgroundTask, silent = false) {
    const path = task.logPath;
    if (!props.host || !path) {
      setTail(null);
      setLoadError(null);
      return;
    }
    const seq = ++fetchSeq;
    if (!silent) setLoading(true);
    setLoadError(null);
    try {
      const res = await invoke<TaskLogTail>("read_task_log_tail", {
        host: props.host,
        path,
        maxBytes: DEFAULT_LOG_MAX_BYTES,
      });
      if (seq !== fetchSeq) return;
      setTail(res);
      setLastUpdated(
        new Date().toLocaleTimeString("zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        }),
      );
      if (stickToBottom) {
        window.requestAnimationFrame(() => {
          if (logPreRef) logPreRef.scrollTop = logPreRef.scrollHeight;
        });
      }
    } catch (err) {
      if (seq !== fetchSeq) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === fetchSeq) setLoading(false);
    }
  }

  createEffect(() => {
    const task = props.task;
    const isVisible = props.visible;
    const host = props.host;
    const shouldPoll = isBackgroundTaskRunning(task.status) && autoRefresh();

    setTail(null);
    setLoadError(null);
    setLastUpdated("");
    setCmdExpanded(false);
    stickToBottom = true;

    if (!isVisible || !host || !task.logPath) return;

    void fetchLogTail(task, false);
    if (!shouldPoll) return;

    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchLogTail(task, true);
      }
    }, 2500);
    onCleanup(() => window.clearInterval(timer));
  });

  const displayedLogText = createMemo(() => {
    const live = tail();
    if (live?.exists && live.content.trim().length > 0) {
      return live.content;
    }
    const fallback = props.task.output?.trim();
    if (fallback) return fallback;
    return "";
  });

  const logFontStyle = createMemo(() => {
    const cfg = props.terminalSettings;
    const style: Record<string, string> = {};
    if (cfg?.terminalFontFamily?.trim()) {
      style["font-family"] = cfg.terminalFontFamily.trim();
    }
    if (typeof cfg?.terminalFontSize === "number" && Number.isFinite(cfg.terminalFontSize)) {
      style["font-size"] = `${Math.max(11, Math.min(20, Math.round(cfg.terminalFontSize)))}px`;
    }
    if (typeof cfg?.terminalLineHeight === "number" && Number.isFinite(cfg.terminalLineHeight)) {
      style["line-height"] = String(Math.max(1.1, Math.min(2.2, cfg.terminalLineHeight)));
    }
    return style;
  });

  async function handleCopy() {
    const text = displayedLogText() || props.task.command || "";
    if (!text) return;
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  }

  function handleLogScroll() {
    if (!logPreRef) return;
    const distance = logPreRef.scrollHeight - logPreRef.scrollTop - logPreRef.clientHeight;
    stickToBottom = distance < 32;
  }

  return (
    <div class="bgt-term-view">
      <div class="bgt-term-subbar">
        <div class="bgt-term-subbar-main" title={props.task.title}>
          <span
            class="bgt-item-dot"
            classList={{
              "is-running": isRunning(),
              "is-done": props.task.status === "done" && !isFailed(),
              "is-failed": isFailed(),
              "is-canceled": props.task.status === "canceled",
            }}
            aria-hidden="true"
          />
          <span class="bgt-term-title">{props.task.title}</span>
          <Badge tone={statusBadgeTone(props.task)}>{statusLabel(props.task)}</Badge>
          <Show when={typeof props.task.exitCode === "number"}>
            <Badge tone={isFailed() ? "danger" : "muted"}>
              {t.exitCodeLabel(props.task.exitCode!)}
            </Badge>
          </Show>
          <Show when={props.task.duration}>
            {(dur) => <span class="bgt-term-duration">{dur()}</span>}
          </Show>
        </div>

        <div class="bgt-term-actions">
          <Show when={isRunning() && props.onStopAll}>
            <button
              type="button"
              class="icon bgt-term-stop-btn"
              disabled={Boolean(props.stopping)}
              title={
                props.stopping
                  ? t.stoppingLabel
                  : (props.runningCount ?? 1) > 1
                    ? t.stopAllTooltip(props.runningCount ?? 1)
                    : t.stopSingleTooltip
              }
              aria-label={
                props.stopping
                  ? t.stoppingLabel
                  : (props.runningCount ?? 1) > 1
                    ? t.stopAllTooltip(props.runningCount ?? 1)
                    : t.stopSingleTooltip
              }
              onClick={() => props.onStopAll?.()}
            >
              <Show
                when={!props.stopping}
                fallback={<Loader2 size={ICON_SIZE.sm} class="spin" />}
              >
                <Square size={ICON_SIZE.xs} />
              </Show>
            </button>
          </Show>
          <Show when={props.onJumpToMessage}>
            <button
              type="button"
              class="icon"
              title={t.jumpToMessage}
              aria-label={t.jumpToMessage}
              onClick={() => props.onJumpToMessage?.(props.task.messageIndex)}
            >
              <CornerUpLeft size={ICON_SIZE.sm} />
            </button>
          </Show>
          <Show when={canTailDisk() && isRunning()}>
            <label class="bgt-term-autorefresh" title={t.autoRefresh}>
              <input
                type="checkbox"
                checked={autoRefresh()}
                onChange={(e) => setAutoRefresh(e.currentTarget.checked)}
              />
              <span>{t.autoRefresh}</span>
            </label>
          </Show>
          <Show when={canTailDisk()}>
            <button
              type="button"
              class="icon"
              title={t.refreshNow}
              aria-label={t.refreshNow}
              disabled={loading()}
              onClick={() => void fetchLogTail(props.task, false)}
            >
              <RefreshCw size={ICON_SIZE.sm} classList={{ spin: loading() }} />
            </button>
          </Show>
          <button
            type="button"
            class="icon"
            title={copied() ? t.copiedLog : t.copyLog}
            aria-label={copied() ? t.copiedLog : t.copyLog}
            disabled={!displayedLogText() && !props.task.command}
            onClick={() => void handleCopy()}
          >
            <Show when={copied()} fallback={<Copy size={ICON_SIZE.sm} />}>
              <Check size={ICON_SIZE.sm} />
            </Show>
          </button>
        </div>
      </div>

      <Show when={props.task.command?.trim()}>
        {(cmd) => (
          <button
            type="button"
            class="bgt-term-cmdbar"
            classList={{ "is-expanded": cmdExpanded() }}
            title={cmd()}
            onClick={() => setCmdExpanded((prev) => !prev)}
          >
            <span class="bgt-term-cmd-prompt" aria-hidden="true">
              $
            </span>
            <code class="bgt-term-cmd-text">{cmd()}</code>
          </button>
        )}
      </Show>

      <Show when={loadError()}>
        {(err) => (
          <div class="bgt-term-error" role="alert">
            {t.logErrorPrefix}
            {err()}
          </div>
        )}
      </Show>

      <div class="bgt-term-log-stage">
        <Show
          when={!loading() || Boolean(displayedLogText())}
          fallback={
            <div class="bgt-term-placeholder">
              <Loader2 size={ICON_SIZE.sm} class="spin" />
              <span>{t.refreshNow}</span>
            </div>
          }
        >
          <Show
            when={displayedLogText()}
            fallback={
              <div class="bgt-term-placeholder">
                <span>{tail() && !tail()!.exists ? t.logMissing : t.logEmpty}</span>
              </div>
            }
          >
            {(text) => (
              <pre
                ref={logPreRef}
                class="bgt-term-log-pre"
                style={logFontStyle()}
                onScroll={handleLogScroll}
              >
                {text()}
              </pre>
            )}
          </Show>
        </Show>
      </div>

      <Show when={props.task.logPath}>
        {(lp) => (
          <div class="bgt-term-footer">
            <code class="bgt-term-footer-path" title={lp()}>
              {lp()}
            </code>
            <Show when={tail()?.truncated}>
              <span class="bgt-term-footer-meta">
                {t.logTruncatedNote(formatBytes(tail()!.sizeBytes))}
              </span>
            </Show>
            <Show when={lastUpdated()}>
              {(ts) => <span class="bgt-term-footer-meta">{t.lastUpdatedAt(ts())}</span>}
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}
