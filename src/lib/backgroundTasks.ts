import type { HistorySegment } from "../components/AssistantTimeline";

export type BackgroundTaskMessageLike = {
  segments?: readonly HistorySegment[];
};

export type SessionBackgroundTask = {
  taskId: string;
  title: string;
  command?: string | null;
  status: "running" | "done" | "failed" | "canceled" | string;
  duration?: string | null;
  exitCode?: number | null;
  logPath?: string | null;
  output?: string | null;
  messageIndex: number;
  segmentIndex: number;
};

export type SessionBackgroundTaskSummary = {
  tasks: SessionBackgroundTask[];
  runningTasks: SessionBackgroundTask[];
  finishedTasks: SessionBackgroundTask[];
  totalCount: number;
  runningCount: number;
  primaryRunningTask: SessionBackgroundTask | null;
};

export function isBackgroundTaskRunning(status?: string | null): boolean {
  return (status ?? "").trim().toLowerCase() === "running";
}

export function isBackgroundTaskFailed(task: {
  status?: string | null;
  exitCode?: number | null;
}): boolean {
  const s = (task.status ?? "").trim().toLowerCase();
  return s === "failed" || s === "error" || (typeof task.exitCode === "number" && task.exitCode !== 0);
}

/**
 * Distinguishes shell command background tasks from timer/schedule tasks
 * so dock strips and terminal lists can pick the right icon & monospace typography.
 */
export function isCommandBackgroundTask(task: {
  title?: string | null;
  command?: string | null;
}): boolean {
  const cmd = (task.command ?? "").trim();
  if (!cmd) return false;
  const title = (task.title ?? "").trim().toLowerCase();
  if (/^(timer|cron|schedule)\b/.test(title) || /\btimer$/.test(title)) {
    return false;
  }
  return true;
}

/**
 * Resolves which background task (if any) should stay selected inside the Terminal panel
 * when either an explicit open request arrives or the active conversation's task list changes.
 */
export function resolveTerminalTaskSelection(
  tasks: readonly SessionBackgroundTask[],
  currentTaskId: string | null,
  requestedTaskId?: string | null,
): string | null {
  if (tasks.length === 0) return null;
  const requested = requestedTaskId?.trim();
  if (requested && tasks.some((t) => t.taskId === requested)) {
    return requested;
  }
  if (requestedTaskId !== undefined) {
    // Explicit open request without a specific/matching taskId: prefer first running task, else newest task.
    return tasks.find((t) => isBackgroundTaskRunning(t.status))?.taskId ?? tasks[0].taskId;
  }
  if (!currentTaskId) return null;
  if (tasks.some((t) => t.taskId === currentTaskId)) return currentTaskId;
  // Previous task no longer exists (e.g. switched conversation): keep task mode only if the new session has tasks.
  return tasks.find((t) => isBackgroundTaskRunning(t.status))?.taskId ?? tasks[0].taskId;
}

export function compactTaskCommandPreview(command?: string | null, maxLen = 96): string {
  const trimmed = command?.trim();
  if (!trimmed) return "";
  const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? trimmed;
  if (firstLine.length <= maxLen) return firstLine;
  return `${firstLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Extracts and deduplicates all background task segments in a conversation,
 * preserving the latest state per taskId and sorting running tasks first (newest first).
 */
export function extractSessionBackgroundTasks(
  messages: readonly BackgroundTaskMessageLike[] | null | undefined,
): SessionBackgroundTask[] {
  if (!messages || messages.length === 0) return [];

  const byKey = new Map<string, SessionBackgroundTask>();
  const order: string[] = [];

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const segs = messages[msgIdx]?.segments;
    if (!segs || segs.length === 0) continue;
    for (let segIdx = 0; segIdx < segs.length; segIdx++) {
      const seg = segs[segIdx];
      if (!seg || seg.kind !== "task") continue;
      const key = seg.taskId?.trim() || `msg-${msgIdx}-seg-${segIdx}`;
      const existing = byKey.get(key);
      if (!existing) {
        order.push(key);
      }
      byKey.set(key, {
        taskId: seg.taskId || key,
        title: seg.title?.trim() || compactTaskCommandPreview(seg.command, 64) || "后台任务",
        command: seg.command ?? existing?.command ?? null,
        status: seg.status || "running",
        duration: seg.duration ?? existing?.duration ?? null,
        exitCode: seg.exitCode ?? existing?.exitCode ?? null,
        logPath: seg.logPath ?? existing?.logPath ?? null,
        output: seg.output ?? existing?.output ?? null,
        messageIndex: msgIdx,
        segmentIndex: segIdx,
      });
    }
  }

  const indexMap = new Map<string, number>();
  order.forEach((k, i) => indexMap.set(k, i));

  return order
    .map((k) => byKey.get(k)!)
    .sort((a, b) => {
      const aRun = isBackgroundTaskRunning(a.status) ? 1 : 0;
      const bRun = isBackgroundTaskRunning(b.status) ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      const aOrder = indexMap.get(a.taskId) ?? a.messageIndex;
      const bOrder = indexMap.get(b.taskId) ?? b.messageIndex;
      return bOrder - aOrder;
    });
}

export function summarizeSessionBackgroundTasks(
  messages: readonly BackgroundTaskMessageLike[] | null | undefined,
): SessionBackgroundTaskSummary {
  const tasks = extractSessionBackgroundTasks(messages);
  const runningTasks = tasks.filter((t) => isBackgroundTaskRunning(t.status));
  const finishedTasks = tasks.filter((t) => !isBackgroundTaskRunning(t.status));
  return {
    tasks,
    runningTasks,
    finishedTasks,
    totalCount: tasks.length,
    runningCount: runningTasks.length,
    primaryRunningTask: runningTasks[0] ?? null,
  };
}

export function formatRunningBackgroundTasksTooltip(
  runningTasks: readonly SessionBackgroundTask[],
): string | undefined {
  if (runningTasks.length === 0) return undefined;
  const previews = runningTasks
    .slice(0, 3)
    .map((t) => compactTaskCommandPreview(t.title || t.command, 42))
    .filter(Boolean);
  const suffix = runningTasks.length > 3 ? ` 等 ${runningTasks.length} 项` : "";
  if (previews.length === 0) {
    return `后台任务运行中（${runningTasks.length}）`;
  }
  return `后台任务运行中（${runningTasks.length}）：${previews.join("、")}${suffix}`;
}
