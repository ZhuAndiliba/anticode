import {
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileCode,
  Loader2,
  MessageSquareText,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-solid";
import { For, Match, Show, Switch, createMemo, createSignal, type JSX } from "solid-js";
import "./LiveActivityFeed.css";

export type ActivityStatus =
  | "running"
  | "in_progress"
  | "done"
  | "completed"
  | "failed"
  | "error"
  | string;

export type LiveActivityItem = {
  stepId: string;
  kind: string;
  label: string;
  detail?: string;
  status: ActivityStatus;
  diffAdded?: number;
  diffRemoved?: number;
  durationMs?: number;
  filePath?: string;
};

export type LiveActivityFeedProps = {
  items: readonly LiveActivityItem[];
  commentary?: string;
  streaming?: boolean;
  defaultExpanded?: boolean;
  onOpenFile?: (path: string) => void;
  class?: string;
};

function isItemActive(status: string): boolean {
  const s = status.trim().toLowerCase();
  return s === "running" || s === "in_progress" || s === "active" || s === "pending";
}

function isItemFailed(status: string): boolean {
  const s = status.trim().toLowerCase();
  return s === "failed" || s === "error";
}

function formatDuration(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function baseFileName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function KindIcon(props: { kind: string }): JSX.Element {
  const norm = () => props.kind.trim().toLowerCase();
  return (
    <Switch fallback={<Wrench size={12} />}>
      <Match when={norm() === "command" || norm() === "terminal" || norm() === "shell"}>
        <Terminal size={12} />
      </Match>
      <Match when={norm() === "file" || norm() === "edit" || norm() === "read" || norm() === "write"}>
        <FileCode size={12} />
      </Match>
      <Match when={norm() === "search" || norm() === "grep" || norm() === "find"}>
        <Search size={12} />
      </Match>
      <Match when={norm() === "commentary"}>
        <MessageSquareText size={12} />
      </Match>
      <Match when={norm() === "thinking" || norm() === "reasoning"}>
        <Sparkles size={12} />
      </Match>
    </Switch>
  );
}

export function LiveActivityFeed(props: LiveActivityFeedProps): JSX.Element {
  const [expanded, setExpanded] = createSignal(Boolean(props.defaultExpanded));

  const commentaryItems = createMemo(() =>
    props.items.filter((it) => it.kind.trim().toLowerCase() === "commentary"),
  );

  const toolItems = createMemo(() =>
    props.items.filter((it) => it.kind.trim().toLowerCase() !== "commentary"),
  );

  const activeItems = createMemo(() => toolItems().filter((it) => isItemActive(it.status)));
  const completedItems = createMemo(() => toolItems().filter((it) => !isItemActive(it.status)));

  const latestCommentary = createMemo(() => {
    if (props.commentary?.trim()) return props.commentary.trim();
    const list = commentaryItems();
    if (list.length === 0) return "";
    const last = list[list.length - 1];
    return (last.detail || last.label).trim();
  });

  const totalDiff = createMemo(() => {
    let added = 0;
    let removed = 0;
    for (const item of toolItems()) {
      if (typeof item.diffAdded === "number" && item.diffAdded > 0) added += item.diffAdded;
      if (typeof item.diffRemoved === "number" && item.diffRemoved > 0) removed += item.diffRemoved;
    }
    return { added, removed, hasDiff: added > 0 || removed > 0 };
  });

  const hasFailed = createMemo(() => completedItems().some((it) => isItemFailed(it.status)));

  const hasVisibleContent = createMemo(
    () => props.items.length > 0 || Boolean(latestCommentary()),
  );

  const headerTitle = createMemo(() => {
    const active = activeItems();
    if (active.length > 0) {
      return active[active.length - 1].label;
    }
    if (props.streaming && toolItems().length === 0) {
      return "正在思考与准备工具调用";
    }
    const count = completedItems().length;
    return count > 0 ? `已完成 ${count} 项操作` : "过程活动";
  });

  return (
    <Show when={hasVisibleContent()}>
      <div
        class={props.class ? `live-activity-feed ${props.class}` : "live-activity-feed"}
        classList={{
          "is-streaming": Boolean(props.streaming) || activeItems().length > 0,
          "is-expanded": expanded(),
        }}
      >
        {/* Summary toggle header */}
        <button
          type="button"
          class="live-activity-header"
          aria-expanded={expanded()}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span class="live-activity-header-lead">
            <Switch fallback={<Activity size={13} class="live-activity-icon-neutral" />}>
              <Match when={activeItems().length > 0 || props.streaming}>
                <Loader2 size={13} class="live-activity-icon-spin" />
              </Match>
              <Match when={hasFailed()}>
                <XCircle size={13} class="live-activity-icon-danger" />
              </Match>
              <Match when={completedItems().length > 0}>
                <CheckCircle2 size={13} class="live-activity-icon-done" />
              </Match>
            </Switch>

            <span class="live-activity-title">{headerTitle()}</span>
          </span>

          <span class="live-activity-header-meta">
            <Show when={totalDiff().hasDiff}>
              <span class="live-activity-diff-pill">
                <span class="diff-add">+{totalDiff().added}</span>
                <span class="diff-slash">/</span>
                <span class="diff-del">-{totalDiff().removed}</span>
              </span>
            </Show>

            <Show when={completedItems().length > 0}>
              <span class="live-activity-count">
                {activeItems().length > 0
                  ? `已完成 ${completedItems().length} 步`
                  : `${completedItems().length} 步`}
              </span>
            </Show>

            <Show when={completedItems().length > 0 || commentaryItems().length > 0}>
              <span class="live-activity-chevron" aria-hidden="true">
                <Show when={expanded()} fallback={<ChevronDown size={13} />}>
                  <ChevronUp size={13} />
                </Show>
              </span>
            </Show>
          </span>
        </button>

        {/* Active running step spotlight (always visible while running) */}
        <Show when={activeItems().length > 0}>
          <div class="live-activity-active-list">
            <For each={activeItems()}>
              {(item) => (
                <div class="live-activity-active-row">
                  <span class="live-activity-kind-badge is-active">
                    <KindIcon kind={item.kind} />
                  </span>
                  <div class="live-activity-step-body">
                    <div class="live-activity-step-top">
                      <span class="live-activity-step-label">{item.label}</span>
                      <Show when={item.filePath}>
                        {(fp) => (
                          <button
                            type="button"
                            class="live-activity-file-btn"
                            title={fp()}
                            onClick={() => props.onOpenFile?.(fp())}
                          >
                            {baseFileName(fp())}
                          </button>
                        )}
                      </Show>
                    </div>
                    <Show when={item.detail}>
                      <div class="live-activity-step-detail">{item.detail}</div>
                    </Show>
                  </div>
                  <Loader2 size={12} class="live-activity-icon-spin" />
                </div>
              )}
            </For>
          </div>
        </Show>

        {/* Live intermediate commentary snippet */}
        <Show when={latestCommentary()}>
          {(note) => (
            <div class="live-activity-commentary">
              <MessageSquareText size={12} class="live-activity-commentary-icon" />
              <span>{note()}</span>
            </div>
          )}
        </Show>

        {/* Collapsible completed steps timeline */}
        <Show when={expanded() && completedItems().length > 0}>
          <div class="live-activity-timeline">
            <For each={completedItems()}>
              {(item) => {
                const failed = () => isItemFailed(item.status);
                const hasStepDiff = () =>
                  (item.diffAdded !== undefined && item.diffAdded > 0) ||
                  (item.diffRemoved !== undefined && item.diffRemoved > 0);
                const dur = () => formatDuration(item.durationMs);
                return (
                  <div
                    class="live-activity-step"
                    classList={{ "is-failed": failed() }}
                  >
                    <span class="live-activity-step-status" aria-hidden="true">
                      <Show
                        when={failed()}
                        fallback={<CheckCircle2 size={12} class="live-activity-icon-done" />}
                      >
                        <XCircle size={12} class="live-activity-icon-danger" />
                      </Show>
                    </span>

                    <span class="live-activity-kind-badge">
                      <KindIcon kind={item.kind} />
                    </span>

                    <div class="live-activity-step-body">
                      <div class="live-activity-step-top">
                        <span class="live-activity-step-label">{item.label}</span>

                        <Show when={item.filePath}>
                          {(fp) => (
                            <button
                              type="button"
                              class="live-activity-file-btn"
                              title={fp()}
                              onClick={() => props.onOpenFile?.(fp())}
                            >
                              {baseFileName(fp())}
                            </button>
                          )}
                        </Show>

                        <Show when={hasStepDiff()}>
                          <span class="live-activity-diff-pill is-inline">
                            <span class="diff-add">+{item.diffAdded ?? 0}</span>
                            <span class="diff-slash">/</span>
                            <span class="diff-del">-{item.diffRemoved ?? 0}</span>
                          </span>
                        </Show>

                        <Show when={dur()}>
                          {(d) => <span class="live-activity-dur">{d()}</span>}
                        </Show>
                      </div>

                      <Show when={item.detail}>
                        <div class="live-activity-step-detail">{item.detail}</div>
                      </Show>
                    </div>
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
