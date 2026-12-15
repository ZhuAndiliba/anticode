import { invoke } from "@tauri-apps/api/core";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Loader2,
  RefreshCw,
  StopCircle,
  Terminal,
  Wrench,
} from "lucide-solid";
import { For, Match, Show, Switch, createEffect, createSignal, onCleanup, type JSX } from "solid-js";
import { MarkdownMessage, type FileLinkInfo } from "./MarkdownMessage";
import "./AssistantTimeline.css";

export type HistorySegment =
  | { kind: "text"; text: string }
  | { kind: "tools"; summary: string; items: string[] }
  | { kind: "event"; label: string; detail?: string | null }
  | {
      kind: "task";
      taskId: string;
      title: string;
      command?: string | null;
      status: "running" | "done" | "failed" | "canceled" | string;
      duration?: string | null;
      exitCode?: number | null;
      logPath?: string | null;
      output?: string | null;
    };

type TaskLogTail = {
  content: string;
  truncated: boolean;
  sizeBytes: number;
  exists: boolean;
};

export type AssistantTimelineProps = {
  host?: string;
  project?: string;
  segments: readonly HistorySegment[];
  streaming?: boolean;
  onOpenFile?: (path: string) => void;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onFileLinkContextMenu?: (info: FileLinkInfo, event: MouseEvent) => void;
  onOpenSwarm?: (target?: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  onForkHere?: () => void;
  onQuote?: (text: string) => void;
  onAskBtw?: (text: string) => void;
};

function ToolBatchRow(props: { summary: string; items: readonly string[] }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  return (
    <div class="ag-tl-group" classList={{ "is-open": open() }}>
      <button
        type="button"
        class="ag-tl-toggle"
        aria-expanded={open()}
        onClick={() => setOpen((v) => !v)}
      >
        <span class="ag-tl-toggle-label">{props.summary}</span>
        <ChevronRight size={13} class="ag-tl-chevron" classList={{ "is-open": open() }} />
      </button>
      <Show when={open() && props.items.length > 0}>
        <div class="ag-tl-rail">
          <For each={props.items}>
            {(item) => (
              <div class="ag-tl-rail-item">
                <Wrench size={12} class="ag-tl-rail-icon" />
                <span>{item}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function EventRow(props: { label: string; detail?: string | null }): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const hasDetail = () => Boolean(props.detail && props.detail.trim());
  return (
    <div class="ag-tl-group" classList={{ "is-open": open() }}>
      <Show
        when={hasDetail()}
        fallback={
          <div class="ag-tl-event-static">
            <Terminal size={12} class="ag-tl-rail-icon" />
            <span>{props.label}</span>
          </div>
        }
      >
        <button
          type="button"
          class="ag-tl-toggle ag-tl-event-toggle"
          aria-expanded={open()}
          onClick={() => setOpen((v) => !v)}
        >
          <span class="ag-tl-toggle-label">{props.label}</span>
          <ChevronRight size={13} class="ag-tl-chevron" classList={{ "is-open": open() }} />
        </button>
        <Show when={open()}>
          <div class="ag-tl-rail">
            <div class="ag-tl-event-detail">{props.detail}</div>
          </div>
        </Show>
      </Show>
    </div>
  );
}

function TaskCardRow(props: {
  host?: string;
  task: Extract<HistorySegment, { kind: "task" }>;
}): JSX.Element {
  const [open, setOpen] = createSignal(false);
  const [liveLog, setLiveLog] = createSignal<string | null>(null);
  const [loadingLog, setLoadingLog] = createSignal(false);
  const [logError, setLogError] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  let logPreRef: HTMLPreElement | undefined;

  const isRunning = () => props.task.status === "running";
  const canTailRemote = () => Boolean(props.host && props.task.logPath);

  const displayedLog = () => {
    const live = liveLog();
    if (live !== null && live.trim().length > 0) return live;
    return props.task.output ?? "";
  };

  async function fetchLiveLog() {
    const host = props.host;
    const path = props.task.logPath;
    if (!host || !path) return;
    setLoadingLog(true);
    setLogError(null);
    try {
      const res = await invoke<TaskLogTail>("read_task_log_tail", {
        host,
        path,
        maxBytes: 32_768,
      });
      if (res.exists) {
        setLiveLog(res.content);
        window.requestAnimationFrame(() => {
          if (logPreRef) logPreRef.scrollTop = logPreRef.scrollHeight;
        });
      }
    } catch (err) {
      setLogError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingLog(false);
    }
  }

  createEffect(() => {
    if (!open() || !canTailRemote()) return;
    void fetchLiveLog();
    if (!isRunning()) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchLiveLog();
      }
    }, 2500);
    onCleanup(() => window.clearInterval(timer));
  });

  const statusText = () => {
    switch (props.task.status) {
      case "running":
        return "后台运行中";
      case "done":
        return "已完成";
      case "failed":
        return "执行失败";
      case "canceled":
        return "已停止";
      default:
        return props.task.status || "后台任务";
    }
  };

  const firstCommandLine = () => {
    const cmd = props.task.command?.trim();
    if (!cmd) return "";
    const line = cmd.split(/\r?\n/).find((l) => l.trim().length > 0) ?? cmd;
    return line.length > 120 ? `${line.slice(0, 120)}…` : line;
  };

  const handleCopyLog = async (e: MouseEvent) => {
    e.stopPropagation();
    const content = displayedLog() || props.task.command || "";
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  };

  return (
    <div class="ag-tl-task" data-status={props.task.status}>
      <button
        type="button"
        class="ag-tl-task-head"
        aria-expanded={open()}
        onClick={() => setOpen((v) => !v)}
      >
        <span class="ag-tl-task-badge" data-status={props.task.status}>
          <Show when={props.task.status === "running"}>
            <Loader2 size={12} class="ag-tl-spin" />
          </Show>
          <Show when={props.task.status === "done"}>
            <CheckCircle2 size={12} />
          </Show>
          <Show when={props.task.status === "failed"}>
            <AlertCircle size={12} />
          </Show>
          <Show when={props.task.status === "canceled"}>
            <StopCircle size={12} />
          </Show>
          <span>{statusText()}</span>
        </span>
        <span class="ag-tl-task-title" title={props.task.title}>
          {props.task.title}
        </span>
        <span class="ag-tl-task-meta">
          <Show when={props.task.duration}>
            {(dur) => <span class="ag-tl-task-chip">{dur()}</span>}
          </Show>
          <Show when={props.task.exitCode !== null && props.task.exitCode !== undefined}>
            <span class="ag-tl-task-chip" data-err={props.task.exitCode !== 0 ? "true" : undefined}>
              exit {props.task.exitCode}
            </span>
          </Show>
          <span class="ag-tl-task-toggle-hint">{open() ? "收起日志" : "查看日志"}</span>
          <ChevronRight size={13} class="ag-tl-chevron" classList={{ "is-open": open() }} />
        </span>
      </button>

      <Show when={open()}>
        <div class="ag-tl-task-body">
          <div class="ag-tl-task-bar">
            <span class="ag-tl-task-cmd" title={props.task.command ?? ""}>
              <Terminal size={12} />
              <code>{firstCommandLine() || props.task.taskId}</code>
            </span>
            <div class="ag-tl-task-actions">
              <Show when={canTailRemote()}>
                <button
                  type="button"
                  class="ag-tl-task-btn"
                  disabled={loadingLog()}
                  title="拉取最新日志尾部"
                  onClick={(e) => {
                    e.stopPropagation();
                    void fetchLiveLog();
                  }}
                >
                  <RefreshCw size={11} class={loadingLog() ? "ag-tl-spin" : ""} />
                  <span>刷新</span>
                </button>
              </Show>
              <button
                type="button"
                class="ag-tl-task-btn"
                title="复制日志内容"
                onClick={(e) => void handleCopyLog(e)}
              >
                <Show when={copied()} fallback={<Copy size={11} />}>
                  <Check size={11} />
                </Show>
                <span>{copied() ? "已复制" : "复制"}</span>
              </button>
            </div>
          </div>
          <Show when={logError()}>
            {(err) => <div class="ag-tl-task-err">读取日志失败：{err()}</div>}
          </Show>
          <pre class="ag-tl-task-log" ref={logPreRef}>
            {displayedLog() ||
              (isRunning() ? "任务正在后台执行中，暂未产生新输出…" : "暂无可展示的输出日志。")}
          </pre>
        </div>
      </Show>
    </div>
  );
}

export function AssistantTimeline(props: AssistantTimelineProps): JSX.Element {
  const lastTextIndex = () => {
    for (let i = props.segments.length - 1; i >= 0; i--) {
      if (props.segments[i].kind === "text") return i;
    }
    return -1;
  };

  return (
    <div class="ag-timeline">
      <For each={props.segments}>
        {(seg, idx) => (
          <Switch>
            <Match when={seg.kind === "text"}>
              {(() => {
                const textSeg = seg as Extract<HistorySegment, { kind: "text" }>;
                const isLastText = () => idx() === lastTextIndex();
                const isTailSegment = () => idx() === props.segments.length - 1;
                return (
                  <div class="ag-tl-text">
                    <MarkdownMessage
                      role="assistant"
                      host={props.host}
                      project={props.project}
                      text={textSeg.text}
                      streaming={Boolean(props.streaming && isTailSegment())}
                      showSuggestions={false}
                      showActions={!props.streaming && Boolean(textSeg.text)}
                      onOpenFile={props.onOpenFile}
                      onOpenFileAtLine={props.onOpenFileAtLine}
                      onFileLinkContextMenu={props.onFileLinkContextMenu}
                      onOpenSwarm={props.onOpenSwarm}
                      onOpenConversation={props.onOpenConversation}
                      onForkHere={isLastText() ? props.onForkHere : undefined}
                      onQuote={props.onQuote}
                      onAskBtw={props.onAskBtw}
                    />
                  </div>
                );
              })()}
            </Match>
            <Match when={seg.kind === "tools"}>
              {(() => {
                const toolSeg = seg as Extract<HistorySegment, { kind: "tools" }>;
                return <ToolBatchRow summary={toolSeg.summary} items={toolSeg.items} />;
              })()}
            </Match>
            <Match when={seg.kind === "event"}>
              {(() => {
                const evSeg = seg as Extract<HistorySegment, { kind: "event" }>;
                return <EventRow label={evSeg.label} detail={evSeg.detail} />;
              })()}
            </Match>
            <Match when={seg.kind === "task"}>
              {(() => {
                const taskSeg = seg as Extract<HistorySegment, { kind: "task" }>;
                return <TaskCardRow host={props.host} task={taskSeg} />;
              })()}
            </Match>
          </Switch>
        )}
      </For>
    </div>
  );
}
