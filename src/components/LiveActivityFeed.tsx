import {
  Check,
  ChevronRight,
  FileCode,
  Loader2,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-solid";
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import "./LiveActivityFeed.css";
import { liveActivityFeedText as zh } from "../locales/zh-CN";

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

function formatElapsed(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  if (sec < 60) return zh.formatElapsed(sec);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? zh.formatElapsed2(m, s) : zh.formatElapsed3(m);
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
      <Match when={norm() === "thinking" || norm() === "reasoning" || norm() === "focus"}>
        <Sparkles size={12} />
      </Match>
    </Switch>
  );
}

export function LiveActivityFeed(props: LiveActivityFeedProps): JSX.Element {
  const [expanded, setExpanded] = createSignal(Boolean(props.defaultExpanded));
  const [startedAtMs, setStartedAtMs] = createSignal<number | null>(null);
  const [elapsedSec, setElapsedSec] = createSignal(0);

  createEffect(() => {
    if (props.streaming) {
      let start = startedAtMs();
      if (start === null) {
        start = Date.now();
        setStartedAtMs(start);
      }
      const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - start!) / 1000)));
      tick();
      const id = window.setInterval(tick, 1000);
      onCleanup(() => window.clearInterval(id));
    }
  });

  // Separate focus updates (used for quiet status title) from concrete step rows;
  // omit commentary duplicates because the assistant message body renders them cleanly.
  const latestFocus = createMemo(() => {
    for (let i = props.items.length - 1; i >= 0; i--) {
      const it = props.items[i];
      if (it.kind.trim().toLowerCase() === "focus" && it.label.trim()) {
        return it.label.trim();
      }
    }
    return "";
  });

  const stepItems = createMemo(() => {
    const items = props.items;
    const lastIdx = items.length - 1;
    return items.filter((it, idx) => {
      const k = it.kind.trim().toLowerCase();
      if (k === "commentary" || k === "focus") return false;
      // Only show a thinking row when it is actively running as the latest step;
      // omit completed intermediate thinking rows so multi-step turns stay quiet.
      if (k === "thinking" || k === "reasoning") {
        return Boolean(props.streaming) && idx === lastIdx && isItemActive(it.status);
      }
      return true;
    });
  });

  const activeItems = createMemo(() =>
    props.streaming ? stepItems().filter((it) => isItemActive(it.status)) : [],
  );
  const completedItems = createMemo(() =>
    props.streaming ? stepItems().filter((it) => !isItemActive(it.status)) : stepItems(),
  );

  const totalDiff = createMemo(() => {
    let added = 0;
    let removed = 0;
    for (const item of stepItems()) {
      if (typeof item.diffAdded === "number" && item.diffAdded > 0) added += item.diffAdded;
      if (typeof item.diffRemoved === "number" && item.diffRemoved > 0) removed += item.diffRemoved;
    }
    return { added, removed, hasDiff: added > 0 || removed > 0 };
  });

  const isWorking = createMemo(() => Boolean(props.streaming) || activeItems().length > 0);
  const hasVisibleContent = createMemo(
    () => stepItems().length > 0 || Boolean(latestFocus()),
  );

  const summaryText = createMemo(() => {
    const elapsed = formatElapsed(elapsedSec());
    const doneCount = completedItems().length;
    const totalCount = stepItems().length;

    if (isWorking()) {
      const focus = latestFocus();
      if (focus) {
        return elapsed ? `${focus} (${elapsed})` : focus;
      }
      const active = activeItems();
      if (active.length > 0) {
        const cur = active[active.length - 1];
        const phrase = cur.detail && cur.detail !== cur.label ? `${cur.label} ${cur.detail}` : cur.label;
        return elapsed ? `${phrase} (${elapsed})` : phrase;
      }
      return elapsed ? zh.summaryText(elapsed) : zh.summaryText2;
    }

    const parts: string[] = [];
    if (elapsed) parts.push(zh.summaryText3(elapsed));
    if (doneCount > 0) parts.push(zh.summaryText4(doneCount));
    else if (totalCount > 0) parts.push(zh.summaryText5(totalCount));
    else if (latestFocus()) parts.push(latestFocus());
    return parts.join("  ") || zh.summaryText6;
  });

  return (
    <Show when={hasVisibleContent()}>
      <div
        class={props.class ? `live-activity-feed ${props.class}` : "live-activity-feed"}
        classList={{
          "is-streaming": isWorking(),
          "is-expanded": expanded(),
        }}
      >
        {/* Official Antigravity style: quiet frameless single-line toggle */}
        <button
          type="button"
          class="live-activity-toggle"
          aria-expanded={expanded()}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <Show when={isWorking()}>
            <Loader2 size={12} class="live-activity-icon-spin" />
          </Show>
          <span class="live-activity-summary">{summaryText()}</span>
          <Show when={totalDiff().hasDiff}>
            <span class="live-activity-diff-inline">
              <span class="diff-add">+{totalDiff().added}</span>
              <span class="diff-del">-{totalDiff().removed}</span>
            </span>
          </Show>
          <Show when={stepItems().length > 0}>
            <ChevronRight
              size={13}
              class="live-activity-chevron"
              classList={{ "is-open": expanded() }}
            />
          </Show>
        </button>

        {/* Quiet indented vertical rail when expanded */}
        <Show when={expanded() && stepItems().length > 0}>
          <div class="live-activity-rail">
            <For each={stepItems()}>
              {(item) => {
                const active = () => Boolean(props.streaming) && isItemActive(item.status);
                const failed = () => isItemFailed(item.status);
                const dur = () => formatDuration(item.durationMs);
                const showDetail = () => {
                  const d = item.detail?.trim() ?? "";
                  return Boolean(d) && d !== item.label.trim() && d.toLowerCase() !== "generic";
                };
                return (
                  <div
                    class="live-activity-row"
                    classList={{ "is-active": active(), "is-failed": failed() }}
                  >
                    <span class="live-activity-row-icon">
                      <Switch fallback={<KindIcon kind={item.kind} />}>
                        <Match when={active()}>
                          <Loader2 size={11} class="live-activity-icon-spin" />
                        </Match>
                        <Match when={failed()}>
                          <XCircle size={11} class="live-activity-icon-danger" />
                        </Match>
                      </Switch>
                    </span>

                    <span class="live-activity-row-label">{item.label}</span>

                    <Show when={item.filePath}>
                      {(fp) => (
                        <button
                          type="button"
                          class="live-activity-file-link"
                          title={fp()}
                          onClick={() => props.onOpenFile?.(fp())}
                        >
                          {baseFileName(fp())}
                        </button>
                      )}
                    </Show>

                    <Show when={showDetail()}>
                      <span class="live-activity-row-detail" title={item.detail}>
                        {item.detail}
                      </span>
                    </Show>

                    <Show
                      when={
                        (item.diffAdded !== undefined && item.diffAdded > 0) ||
                        (item.diffRemoved !== undefined && item.diffRemoved > 0)
                      }
                    >
                      <span class="live-activity-diff-inline">
                        <span class="diff-add">+{item.diffAdded ?? 0}</span>
                        <span class="diff-del">-{item.diffRemoved ?? 0}</span>
                      </span>
                    </Show>

                    <Show when={dur()}>
                      {(d) => <span class="live-activity-row-dur">{d()}</span>}
                    </Show>

                    <Show when={!active() && !failed()}>
                      <Check size={11} class="live-activity-row-check" />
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
