import {
  Check,
  Copy,
  CornerUpLeft,
  FileText,
  Loader2,
  RefreshCw,
  Terminal,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { invoke } from "../lib/backend";
import {
  compactTaskCommandPreview,
  isBackgroundTaskFailed,
  isBackgroundTaskRunning,
  type SessionBackgroundTask,
} from "../lib/backgroundTasks";
import { copyText } from "../lib/clipboard";
import { backgroundTasksText as t } from "../locales/zh-CN";
import { formatBytes } from "../types";
import { Badge, Button, ICON_SIZE, ModalShell } from "./ui";
import "./BackgroundTasksPopover.css";

type TaskLogTail = {
  content: string;
  truncated: boolean;
  sizeBytes: number;
  exists: boolean;
};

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
  onOpen: (taskId?: string) => void;
};

export function BackgroundTasksStatusBar(props: BackgroundTasksStatusBarProps) {
  const primary = () => props.runningTasks[0] ?? null;
  const label = () => {
    const first = primary();
    if (!first) return "";
    const preview = compactTaskCommandPreview(first.title || first.command, 68);
    return props.runningTasks.length > 1
      ? t.statusBarRunningMulti(props.runningTasks.length, preview)
      : t.statusBarRunningSingle(preview);
  };

  return (
    <Show when={primary()}>
      {(first) => (
        <div class="bgt-status-bar" role="status">
          <span class="bgt-status-ring" aria-hidden="true" />
          <span class="bgt-status-bar-text" title={first().command || first().title}>
            {label()}
          </span>
          <button
            type="button"
            class="bgt-status-bar-btn"
            onClick={() => props.onOpen(first().taskId)}
          >
            <FileText size={ICON_SIZE.xs} />
            <span>{t.openLogsBtn}</span>
          </button>
        </div>
      )}
    </Show>
  );
}

export type BackgroundTasksModalProps = {
  open: boolean;
  host: string;
  tasks: readonly SessionBackgroundTask[];
  initialTaskId?: string | null;
  onJumpToMessage?: (messageIndex: number) => void;
  onClose: () => void;
};

export function BackgroundTasksModal(props: BackgroundTasksModalProps) {
  const [selectedTaskId, setSelectedTaskId] = createSignal<string | null>(null);
  const [autoRefresh, setAutoRefresh] = createSignal(true);
  const [tail, setTail] = createSignal<TaskLogTail | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [lastUpdated, setLastUpdated] = createSignal<string>("");
  const [copied, setCopied] = createSignal(false);
  let logPreRef: HTMLPreElement | undefined;
  let stickToBottom = true;
  let fetchSeq = 0;

  const runningTasks = createMemo(() => props.tasks.filter((item) => isBackgroundTaskRunning(item.status)));
  const finishedTasks = createMemo(() => props.tasks.filter((item) => !isBackgroundTaskRunning(item.status)));

  createEffect(() => {
    if (!props.open) return;
    const preferred = props.initialTaskId?.trim();
    if (preferred && props.tasks.some((item) => item.taskId === preferred)) {
      setSelectedTaskId(preferred);
      return;
    }
    const cur = selectedTaskId();
    if (cur && props.tasks.some((item) => item.taskId === cur)) return;
    setSelectedTaskId(props.tasks[0]?.taskId ?? null);
  });

  const activeTask = createMemo<SessionBackgroundTask | null>(() => {
    const id = selectedTaskId();
    if (id) {
      const found = props.tasks.find((item) => item.taskId === id);
      if (found) return found;
    }
    return props.tasks[0] ?? null;
  });

  const canTailDisk = () => Boolean(props.host && activeTask()?.logPath);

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
        maxBytes: 32_768,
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
    if (!props.open) return;
    const task = activeTask();
    setTail(null);
    setLoadError(null);
    setLastUpdated("");
    stickToBottom = true;
    if (!task || !props.host || !task.logPath) return;

    void fetchLogTail(task, false);
    if (!isBackgroundTaskRunning(task.status) || !autoRefresh()) return;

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
    const fallback = activeTask()?.output?.trim();
    if (fallback) return fallback;
    return "";
  });

  async function handleCopy() {
    const text = displayedLogText() || activeTask()?.command || "";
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

  const subtitle = () =>
    runningTasks().length > 0
      ? t.modalSubtitleRunning(runningTasks().length, props.tasks.length)
      : t.modalSubtitleIdle(props.tasks.length);

  function renderTaskRow(task: SessionBackgroundTask) {
    const selected = () => activeTask()?.taskId === task.taskId;
    const running = () => isBackgroundTaskRunning(task.status);
    const failed = () => isBackgroundTaskFailed(task);
    const preview = () => compactTaskCommandPreview(task.command, 64);

    return (
      <button
        type="button"
        class="bgt-list-item"
        classList={{ "is-selected": selected() }}
        onClick={() => setSelectedTaskId(task.taskId)}
      >
        <span
          class="bgt-item-dot"
          classList={{
            "is-running": running(),
            "is-done": task.status === "done" && !failed(),
            "is-failed": failed(),
            "is-canceled": task.status === "canceled",
          }}
          aria-hidden="true"
        />
        <div class="bgt-item-body">
          <div class="bgt-item-title-row">
            <span class="bgt-item-title">{task.title}</span>
            <Show when={task.duration}>
              {(dur) => <span class="bgt-item-meta">{dur()}</span>}
            </Show>
          </div>
          <Show when={preview() && preview() !== task.title}>
            <span class="bgt-item-cmd">{preview()}</span>
          </Show>
        </div>
      </button>
    );
  }

  return (
    <ModalShell
      open={props.open}
      onClose={props.onClose}
      size="xl"
      title={t.modalTitle}
      subtitle={subtitle()}
      modalClass="bgt-modal"
      bodyClass="bgt-modal-body"
    >
      <Show
        when={props.tasks.length > 0}
        fallback={<p class="bgt-empty">{t.emptyTasks}</p>}
      >
        <div class="bgt-layout">
          <aside class="bgt-sidebar" aria-label={t.modalTitle}>
            <Show when={runningTasks().length > 0}>
              <div class="bgt-group">
                <div class="bgt-group-head">
                  <span>{t.groupRunning}</span>
                  <Badge tone="accent">{runningTasks().length}</Badge>
                </div>
                <For each={runningTasks()}>{(item) => renderTaskRow(item)}</For>
              </div>
            </Show>
            <Show when={finishedTasks().length > 0}>
              <div class="bgt-group">
                <div class="bgt-group-head">
                  <span>{t.groupFinished}</span>
                  <Badge tone="muted">{finishedTasks().length}</Badge>
                </div>
                <For each={finishedTasks()}>{(item) => renderTaskRow(item)}</For>
              </div>
            </Show>
          </aside>

          <section class="bgt-detail">
            <Show when={activeTask()}>
              {(task) => (
                <>
                  <div class="bgt-detail-head">
                    <div class="bgt-detail-title-wrap">
                      <div class="bgt-detail-title-row">
                        <strong class="bgt-detail-title">{task().title}</strong>
                        <Badge tone={statusBadgeTone(task())}>{statusLabel(task())}</Badge>
                        <Show when={typeof task().exitCode === "number"}>
                          <Badge tone={isBackgroundTaskFailed(task()) ? "danger" : "muted"}>
                            {t.exitCodeLabel(task().exitCode!)}
                          </Badge>
                        </Show>
                        <Show when={task().duration}>
                          {(dur) => <Badge tone="muted">{dur()}</Badge>}
                        </Show>
                      </div>
                      <span class="bgt-detail-id">{task().taskId}</span>
                    </div>

                    <div class="bgt-detail-actions">
                      <Show when={props.onJumpToMessage}>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            const idx = task().messageIndex;
                            props.onClose();
                            props.onJumpToMessage?.(idx);
                          }}
                        >
                          <CornerUpLeft size={ICON_SIZE.xs} />
                          {t.jumpToMessage}
                        </Button>
                      </Show>
                      <Show when={canTailDisk() && isBackgroundTaskRunning(task().status)}>
                        <label class="bgt-autorefresh-toggle">
                          <input
                            type="checkbox"
                            checked={autoRefresh()}
                            onChange={(e) => setAutoRefresh(e.currentTarget.checked)}
                          />
                          <span>{t.autoRefresh}</span>
                        </label>
                      </Show>
                      <Show when={canTailDisk()}>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={loading()}
                          onClick={() => void fetchLogTail(task(), false)}
                        >
                          <RefreshCw size={ICON_SIZE.xs} classList={{ spin: loading() }} />
                          {t.refreshNow}
                        </Button>
                      </Show>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!displayedLogText() && !task().command}
                        onClick={() => void handleCopy()}
                      >
                        <Show when={copied()} fallback={<Copy size={ICON_SIZE.xs} />}>
                          <Check size={ICON_SIZE.xs} />
                        </Show>
                        {copied() ? t.copiedLog : t.copyLog}
                      </Button>
                    </div>
                  </div>

                  <Show when={task().command}>
                    {(cmd) => (
                      <div class="bgt-meta-block">
                        <span class="bgt-meta-label">{t.commandLabel}</span>
                        <code class="bgt-meta-code">{cmd()}</code>
                      </div>
                    )}
                  </Show>

                  <Show when={task().logPath}>
                    {(lp) => (
                      <div class="bgt-meta-row">
                        <span class="bgt-meta-label">{t.logPathLabel}</span>
                        <code class="bgt-meta-path" title={lp()}>
                          {lp()}
                        </code>
                        <Show when={tail()?.truncated}>
                          <span class="bgt-meta-hint">
                            {t.logTruncatedNote(formatBytes(tail()!.sizeBytes))}
                          </span>
                        </Show>
                        <Show when={lastUpdated()}>
                          {(ts) => <span class="bgt-meta-hint">{t.lastUpdatedAt(ts())}</span>}
                        </Show>
                      </div>
                    )}
                  </Show>

                  <Show when={loadError()}>
                    {(err) => (
                      <div class="bgt-log-error" role="alert">
                        {t.logErrorPrefix}
                        {err()}
                      </div>
                    )}
                  </Show>

                  <div class="bgt-log-box">
                    <Show
                      when={!loading() || Boolean(displayedLogText())}
                      fallback={
                        <div class="bgt-log-placeholder">
                          <Loader2 size={ICON_SIZE.sm} class="spin" />
                          <span>{t.refreshNow}</span>
                        </div>
                      }
                    >
                      <Show
                        when={displayedLogText()}
                        fallback={
                          <div class="bgt-log-placeholder">
                            <span>{tail() && !tail()!.exists ? t.logMissing : t.logEmpty}</span>
                          </div>
                        }
                      >
                        {(text) => (
                          <pre
                            ref={logPreRef}
                            class="bgt-log-pre"
                            onScroll={handleLogScroll}
                          >
                            {text()}
                          </pre>
                        )}
                      </Show>
                    </Show>
                  </div>
                </>
              )}
            </Show>
          </section>
        </div>
      </Show>
    </ModalShell>
  );
}
