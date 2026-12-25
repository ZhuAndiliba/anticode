import type { ReadingFolds } from "./readingPosition";

/**
 * Pure turn-level folding, step batching, metrics aggregation, duration
 * formatting, and ReadingFolds helpers for AntiCode assistant turns.
 *
 * Framework-agnostic: zero DOM, SolidJS, or React runtime dependencies.
 * Aligned with AntiCode's HistorySegment / HistoryActivityItem / LiveActivityEvent.
 */

export type TurnTextSegment = { kind: "text"; text: string };
export type TurnToolsSegment = {
  kind: "tools";
  summary: string;
  items: readonly string[];
  duration?: string | null;
  running?: boolean;
};
export type TurnEventSegment = {
  kind: "event";
  label: string;
  detail?: string | null;
  category?: "thinking" | "reasoning" | "commentary" | "subagent" | "system" | string;
  duration?: string | null;
  running?: boolean;
  subagentId?: string | null;
  subagentTitle?: string | null;
};
export type TurnTaskSegment = {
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
export type TurnThinkingSegment = {
  kind: "thinking";
  text: string;
  durationMs?: number | null;
  streaming?: boolean;
};

export type TurnSegment =
  | TurnTextSegment
  | TurnToolsSegment
  | TurnEventSegment
  | TurnTaskSegment
  | TurnThinkingSegment;

export type TurnActivityItem = {
  kind: string;
  text: string;
};

export type TurnLiveActivity = {
  stepId: string;
  kind: string;
  label: string;
  detail?: string | null;
  status: string;
  durationMs?: number | null;
  filePath?: string | null;
  diffAdded?: number | null;
  diffRemoved?: number | null;
};

export type TurnActionKind =
  | "read"
  | "edit"
  | "search"
  | "list"
  | "command"
  | "agent"
  | "thinking"
  | "event"
  | "tool";

export type ClassifiedToolLabel = {
  action: TurnActionKind;
  target?: string;
  editedFile?: string;
};

export type ActiveStepSummary = {
  id: string;
  source: "live" | "task" | "segment" | "waiting";
  kind: TurnActionKind;
  label: string;
  detail?: string;
  filePath?: string;
  status: string;
  isThinking: boolean;
};

export type TurnBatchBlock = {
  kind: "batch";
  key: string;
  startIndex: number;
  endIndex: number;
  segments: readonly TurnSegment[];
  stepCount: number;
  toolCount: number;
  thinkingCount: number;
  eventCount: number;
  taskCount: number;
  actionCounts: Partial<Record<TurnActionKind, number>>;
  editedFiles: string[];
  durationMs: number;
  hasError: boolean;
  errorCount: number;
  isRunning: boolean;
  isPureThinking: boolean;
};

export type TurnTextBlock = {
  kind: "text";
  index: number;
  text: string;
  isFinalAnswer: boolean;
};

export type TurnStandoutReason = "error-task" | "error-event" | "running-task" | "custom";

export type TurnStandoutBlock = {
  kind: "standout";
  index: number;
  reason: TurnStandoutReason;
  segment: TurnSegment;
};

export type TurnBlock = TurnBatchBlock | TurnTextBlock | TurnStandoutBlock;

export type BuildTurnFoldsInput = {
  segments?: readonly TurnSegment[] | null;
  activities?: readonly TurnActivityItem[] | null;
  liveActivities?: readonly TurnLiveActivity[] | null;
  toolCount?: number | null;
  streaming?: boolean;
  /** True when the trailing text segment has grown recently (~1.5s); false when stalled waiting on the next step. */
  textActivelyStreaming?: boolean;
  cancelled?: boolean;
  durationMs?: number | null;
  startedAtMs?: number | null;
  endedAtMs?: number | null;
  nowMs?: number | null;
  workspaceRoot?: string | null;
  /** Keep failed tasks / error events outside process folds so errors stay visible. */
  standoutErrors?: boolean;
  /** Keep still-running background tasks outside completed turn folds. Default true. */
  standoutRunningTasks?: boolean;
  /** Custom predicate to keep prominent segments outside collapsed process batches. */
  isStandoutSegment?: (segment: TurnSegment, index: number) => boolean;
};

export type TurnFoldSummary = {
  blocks: TurnBlock[];
  processBlocks: TurnBlock[];
  standoutBlocks: TurnStandoutBlock[];
  finalAnswerBlocks: TurnTextBlock[];
  batches: TurnBatchBlock[];
  canFoldProcess: boolean;
  defaultProcessCollapsed: boolean;
  isRunning: boolean;
  isCancelled: boolean;
  stepCount: number;
  toolCount: number;
  thinkingCount: number;
  eventCount: number;
  taskCount: number;
  actionCounts: Partial<Record<TurnActionKind, number>>;
  editedFiles: string[];
  durationMs: number;
  hasDuration: boolean;
  hasError: boolean;
  errorCount: number;
  activeStep: ActiveStepSummary | null;
  latestFocus: string | null;
  workFoldKey: string;
};

export type FormatDurationOptions = {
  /** Minimum displayed seconds for non-zero / live timers (e.g. 1 -> "1s"). */
  minSeconds?: number;
  /** How values under 1000ms are rendered when minSeconds is not set. Default "lt1s". */
  subSecond?: "lt1s" | "ms";
  /** Return empty string when ms === 0. Default false. */
  zeroAsEmpty?: boolean;
};

export const TURN_WORK_FOLD_KEY = "turn:work";

export function turnWorkFoldKey(scope?: string): string {
  const clean = scope?.trim();
  return clean ? `${clean}/${TURN_WORK_FOLD_KEY}` : TURN_WORK_FOLD_KEY;
}

export function turnBatchFoldKey(startIndex: number): string {
  return `turn:batch:${Math.max(0, Math.floor(startIndex))}`;
}

export function isRunningStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const norm = status.trim().toLowerCase();
  return (
    norm === "running" ||
    norm === "in_progress" ||
    norm === "in-progress" ||
    norm === "active" ||
    norm === "pending" ||
    norm === "waiting"
  );
}

export function isErrorStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const norm = status.trim().toLowerCase();
  return norm === "failed" || norm === "error" || norm === "errored" || norm === "timeout";
}

function isFinishedStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const norm = status.trim().toLowerCase();
  return (
    norm === "done" ||
    norm === "completed" ||
    norm === "complete" ||
    norm === "failed" ||
    norm === "error" ||
    norm === "errored" ||
    norm === "timeout" ||
    norm === "canceled" ||
    norm === "cancelled" ||
    norm === "skipped"
  );
}

export function isThinkingKind(kind: string | null | undefined): boolean {
  if (!kind) return false;
  const norm = kind.trim().toLowerCase();
  return norm === "thinking" || norm === "reasoning" || norm === "thought" || norm === "commentary";
}

export function isThinkingSegment(segment: TurnSegment): boolean {
  if (segment.kind === "thinking") return true;
  if (segment.kind === "event") {
    if (isThinkingKind(segment.category)) return true;
    const label = segment.label.trim().toLowerCase();
    return (
      label === "思考" ||
      label === "思考过程" ||
      label === "推理" ||
      label === "thinking" ||
      label === "reasoning" ||
      label.startsWith("思考：") ||
      label.startsWith("思考:") ||
      label.startsWith("推理：") ||
      label.startsWith("推理:") ||
      label.startsWith("thinking:") ||
      label.startsWith("reasoning:")
    );
  }
  return false;
}

export function isErrorSegment(segment: TurnSegment): boolean {
  if (segment.kind === "task") {
    return isErrorStatus(segment.status) || (segment.exitCode != null && segment.exitCode !== 0);
  }
  if (segment.kind === "event") {
    const text = `${segment.label} ${segment.detail ?? ""}`.trim();
    const lower = text.toLowerCase();
    if (
      text.includes("失败") ||
      text.includes("错误") ||
      text.includes("报错") ||
      /\berror\b/.test(lower) ||
      /\bfailed\b/.test(lower)
    ) {
      return true;
    }
    const exitMatch = /exited\s+with\s+code\s+(-?\d+)/i.exec(text);
    if (exitMatch && Number(exitMatch[1]) !== 0) return true;
  }
  if (segment.kind === "tools") {
    return segment.items.some((item) => {
      const lower = item.toLowerCase();
      return item.includes("失败") || /\bfailed\b|\berror\b/.test(lower);
    });
  }
  return false;
}

/**
 * Formats a millisecond duration into a compact, human-readable label for
 * turn chrome ("已处理 Xs" / "已完成 Xs · N 步操作").
 */
export function formatTurnDuration(
  ms: number | null | undefined,
  options: FormatDurationOptions = {},
): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  if (ms === 0 && options.zeroAsEmpty) return "";

  const minSeconds = options.minSeconds;
  if (minSeconds != null && Number.isFinite(minSeconds) && minSeconds > 0 && ms < minSeconds * 1000) {
    return formatTotalSeconds(Math.ceil(minSeconds));
  }

  if (ms < 1000) {
    if (options.subSecond === "ms") {
      return `${Math.round(ms)}ms`;
    }
    return "<1s";
  }

  return formatTotalSeconds(Math.round(ms / 1000));
}

function formatTotalSeconds(totalSec: number): string {
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours === 0) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const parts = [`${hours}h`];
  if (mins > 0) parts.push(`${mins}m`);
  if (secs > 0) parts.push(`${secs}s`);
  return parts.join(" ");
}

/**
 * Parses common task/event duration text (e.g. "450ms", "1.5s", "1m 23s", "01:23")
 * into milliseconds. Returns 0 when unparseable.
 */
export function parseDurationTextMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.trim().replace(/^duration\s*[:：]\s*/i, "");
  if (!cleaned) return 0;

  // Clock format: HH:MM:SS or MM:SS
  const clock = /^(\d+):([0-5]?\d)(?::([0-5]?\d(?:\.\d+)?))?$/.exec(cleaned);
  if (clock) {
    const a = Number(clock[1]);
    const b = Number(clock[2]);
    const c = clock[3] != null ? Number(clock[3]) : null;
    if (c != null) return Math.round((a * 3600 + b * 60 + c) * 1000);
    return Math.round((a * 60 + b) * 1000);
  }

  // Compound units: "1h 2m 3.5s", "2m5s", "450ms", "1.2 s", "12秒", "1分5秒"
  const unitRe = /(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hr|hours?|毫秒|秒|分钟|分|小时|时)(?![a-z])/gi;
  let totalMs = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = unitRe.exec(cleaned)) !== null) {
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value < 0) continue;
    const unit = m[2].toLowerCase();
    matched = true;
    if (unit === "ms" || unit === "msec" || unit.startsWith("millisecond") || unit === "毫秒") {
      totalMs += value;
    } else if (unit === "s" || unit === "sec" || unit.startsWith("second") || unit === "秒") {
      totalMs += value * 1000;
    } else if (unit === "m" || unit === "min" || unit.startsWith("minute") || unit === "分" || unit === "分钟") {
      totalMs += value * 60_000;
    } else if (unit === "h" || unit === "hr" || unit.startsWith("hour") || unit === "时" || unit === "小时") {
      totalMs += value * 3_600_000;
    }
  }
  return matched ? Math.round(totalMs) : 0;
}

/**
 * Normalizes a file path extracted from tool labels or live activities so edits to
 * the same file deduplicate reliably across relative/absolute/Windows/line-range forms.
 */
export function normalizeEditedFilePath(
  rawPath: string,
  workspaceRoot?: string | null,
): string {
  let path = rawPath.trim();
  if (!path) return "";

  // Strip surrounding quotes / backticks / brackets
  path = path.replace(/^["'`(]+/, "").replace(/["'`),;]+$/, "").trim();
  if (!path) return "";

  // Decode file:// URI
  if (/^file:\/\//i.test(path)) {
    try {
      const parsed = new URL(path);
      path = decodeURIComponent(parsed.pathname);
      if (/^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
    } catch {
      path = path.replace(/^file:\/\//i, "");
    }
  }

  // Strip #L12-L34 or :12:4 location suffixes (preserve Windows drive letter like C:/)
  path = path.replace(/#L\d+(?:-L?\d+)?$/i, "");
  const colonLoc = /^(.+?):\d+(?::\d+)?$/.exec(path);
  if (colonLoc && colonLoc[1] && !/^[a-zA-Z]$/.test(colonLoc[1])) {
    path = colonLoc[1];
  }

  path = path.replace(/\\/g, "/");

  // Resolve against workspaceRoot when provided
  if (workspaceRoot && workspaceRoot.trim()) {
    const normRoot = workspaceRoot.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (normRoot) {
      const winStyle = /^[a-zA-Z]:\//.test(normRoot) || /^[a-zA-Z]:\//.test(path);
      const cmpPath = winStyle ? path.toLowerCase() : path;
      const cmpRoot = winStyle ? normRoot.toLowerCase() : normRoot;
      if (cmpPath.startsWith(`${cmpRoot}/`)) {
        path = path.slice(normRoot.length + 1);
      }
    }
  }

  // Collapse duplicate slashes and dot segments
  const isAbsolute = path.startsWith("/");
  const driveMatch = /^([a-zA-Z]:)\/(.*)$/.exec(path);
  const prefix = driveMatch ? `${driveMatch[1]}/` : isAbsolute ? "/" : "";
  const body = driveMatch ? driveMatch[2] : isAbsolute ? path.slice(1) : path;

  const stack: string[] = [];
  for (const part of body.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!prefix) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }

  return `${prefix}${stack.join("/")}`;
}

const EDIT_PREFIX_RE =
  /^(?:编辑文件|写入文件|修改文件|新建文件|创建文件|更新文件|覆盖文件|edit[_\s]?file|write[_\s]?file|replace[_\s]?file(?:[_\s]?content)?|multi[_\s]?replace[_\s]?file(?:[_\s]?content)?|apply[_\s]?edits?|edit|write|edited|wrote|updated|created)\s*(?:[:：]\s*|\s+)(.+)$/i;
const READ_PREFIX_RE =
  /^(?:查看文件|读取文件|阅读文件|read[_\s]?file|view[_\s]?file|read[_\s]?slices|quick[_\s]?outline|read|viewed)\s*(?:[:：]\s*|\s+)(.+)$/i;
const SEARCH_PREFIX_RE =
  /^(?:搜索代码|检索代码|查找文件|搜索|grep(?:[_\s]?search)?|find(?:[_\s]?by[_\s]?name)?|search)\s*(?:[:：]\s*|\s+)(.+)$/i;
const LIST_PREFIX_RE =
  /^(?:列出目录|查看目录|list[_\s]?dir|ls)\s*(?:[:：]\s*|\s+)(.+)$/i;
const COMMAND_PREFIX_RE =
  /^(?:运行命令|执行命令|后台任务|run[_\s]?command|run[_\s]?checks|command|terminal|shell|ran)\s*(?:[:：]\s*|\s+)(.+)$/i;
const AGENT_PREFIX_RE =
  /^(?:启动子\s*agent|子\s*agent|委派子智能体|invoke[_\s]?subagent|subagent|agent)\s*(?:[:：]\s*|\s+)(.+)$/i;
const THINKING_PREFIX_RE =
  /^(?:思考过程|思考|推理|thinking|reasoning|thought)\s*(?:[:：]\s*|\s+)(.*)$/i;

/**
 * Classifies a single tool/activity label string into a semantic action kind,
 * extracting its target and normalized edited file path (if it is an edit/write).
 */
export function classifyToolLabel(
  rawLabel: string,
  workspaceRoot?: string | null,
): ClassifiedToolLabel {
  const label = rawLabel.trim();
  if (!label) return { action: "tool" };

  let m = EDIT_PREFIX_RE.exec(label);
  if (m) {
    const target = m[1].trim();
    const editedFile = normalizeEditedFilePath(target, workspaceRoot);
    return {
      action: "edit",
      target: target || undefined,
      editedFile: editedFile || undefined,
    };
  }
  if ((m = READ_PREFIX_RE.exec(label))) {
    return { action: "read", target: m[1].trim() || undefined };
  }
  if ((m = SEARCH_PREFIX_RE.exec(label))) {
    return { action: "search", target: m[1].trim() || undefined };
  }
  if ((m = LIST_PREFIX_RE.exec(label))) {
    return { action: "list", target: m[1].trim() || undefined };
  }
  if ((m = COMMAND_PREFIX_RE.exec(label))) {
    return { action: "command", target: m[1].trim() || undefined };
  }
  if ((m = AGENT_PREFIX_RE.exec(label))) {
    return { action: "agent", target: m[1].trim() || undefined };
  }
  if ((m = THINKING_PREFIX_RE.exec(label))) {
    return { action: "thinking", target: m[1].trim() || undefined };
  }

  const generic = /^(?:调用工具|执行步骤)\s*[:：]\s*(.+)$/.exec(label);
  if (generic) {
    return { action: "tool", target: generic[1].trim() || undefined };
  }
  return { action: "tool", target: label };
}

function classifyLiveKind(item: TurnLiveActivity, workspaceRoot?: string | null): ClassifiedToolLabel {
  const normKind = item.kind.trim().toLowerCase();
  if (normKind === "edit" || normKind === "write" || normKind === "file_edit" || normKind === "file_write") {
    const candidate = item.filePath?.trim() || item.detail?.trim() || classifyToolLabel(item.label, workspaceRoot).target || "";
    const editedFile = candidate ? normalizeEditedFilePath(candidate, workspaceRoot) : "";
    return {
      action: "edit",
      target: candidate || undefined,
      editedFile: editedFile || undefined,
    };
  }
  if (normKind === "read" || normKind === "view" || normKind === "file") {
    // Check if label itself says edit/write even when kind is generic "file"
    const fromLabel = classifyToolLabel(item.label, workspaceRoot);
    if (fromLabel.action === "edit") {
      const candidate = item.filePath?.trim() || fromLabel.editedFile || "";
      const editedFile = candidate ? normalizeEditedFilePath(candidate, workspaceRoot) : "";
      return { action: "edit", target: candidate || undefined, editedFile: editedFile || undefined };
    }
    return { action: "read", target: item.filePath?.trim() || item.detail?.trim() || fromLabel.target };
  }
  if (normKind === "search" || normKind === "grep" || normKind === "find") {
    return { action: "search", target: item.detail?.trim() || item.label.trim() || undefined };
  }
  if (normKind === "list" || normKind === "listdir") {
    return { action: "list", target: item.detail?.trim() || item.label.trim() || undefined };
  }
  if (normKind === "command" || normKind === "terminal" || normKind === "shell") {
    return { action: "command", target: item.detail?.trim() || item.label.trim() || undefined };
  }
  if (normKind === "agent" || normKind === "subagent") {
    return { action: "agent", target: item.detail?.trim() || item.label.trim() || undefined };
  }
  if (isQuietLiveActivityKind(normKind)) {
    return { action: "thinking", target: item.detail?.trim() || item.label.trim() || undefined };
  }
  return classifyToolLabel(item.label, workspaceRoot);
}

/**
 * Returns true for quiet/non-tool live activity kinds (thinking, reasoning, focus, commentary).
 */
export function isQuietLiveActivityKind(kind: string): boolean {
  const norm = kind.trim().toLowerCase();
  return (
    norm === "thinking" ||
    norm === "reasoning" ||
    norm === "thought" ||
    norm === "focus" ||
    norm === "commentary"
  );
}

/**
 * Returns true if any live activity item represents a concrete tool/command/agent step.
 */
export function hasConcreteLiveActivity(
  items: readonly Pick<TurnLiveActivity, "kind">[] | null | undefined,
): boolean {
  if (!items || items.length === 0) return false;
  return items.some((item) => !isQuietLiveActivityKind(item.kind));
}

/**
 * Extracts normalized, deduplicated edited file paths referenced by a single segment.
 */
export function extractEditedFilesFromSegment(
  segment: TurnSegment,
  workspaceRoot?: string | null,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const norm = normalizeEditedFilePath(raw, workspaceRoot);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  if (segment.kind === "tools") {
    for (const item of segment.items) {
      const info = classifyToolLabel(item, workspaceRoot);
      if (info.editedFile) add(info.editedFile);
    }
  } else if (segment.kind === "event") {
    const info = classifyToolLabel(segment.label, workspaceRoot);
    if (info.editedFile) add(info.editedFile);
  }
  return out;
}

/**
 * Picks the single most relevant active step for the fixed-height LiveActivityRow
 * while a turn is running. Returns null when the turn is not running.
 */
export function pickActiveStep(input: {
  streaming?: boolean;
  textActivelyStreaming?: boolean;
  liveActivities?: readonly TurnLiveActivity[] | null;
  segments?: readonly TurnSegment[] | null;
  workspaceRoot?: string | null;
}): ActiveStepSummary | null {
  const live = input.liveActivities ?? [];
  const segments = input.segments ?? [];

  // 1. Prefer the latest actively running concrete tool/command/agent in liveActivities
  let latestActiveThinking: TurnLiveActivity | null = null;
  let latestFocus: TurnLiveActivity | null = null;
  let latestConcreteLive: TurnLiveActivity | null = null;

  for (let i = live.length - 1; i >= 0; i--) {
    const item = live[i];
    const kindNorm = item.kind.trim().toLowerCase();
    if (kindNorm === "commentary") continue;

    if (kindNorm === "focus") {
      if (!latestFocus && item.label.trim()) latestFocus = item;
      continue;
    }

    if (isRunningStatus(item.status)) {
      if (kindNorm === "thinking" || kindNorm === "reasoning") {
        if (!latestActiveThinking) latestActiveThinking = item;
        continue;
      }
      const classified = classifyLiveKind(item, input.workspaceRoot);
      const detail = item.detail?.trim();
      return {
        id: item.stepId || `live:${i}`,
        source: "live",
        kind: classified.action,
        label: item.label.trim(),
        detail: detail && detail !== item.label.trim() ? detail : undefined,
        filePath: item.filePath?.trim()
          ? normalizeEditedFilePath(item.filePath, input.workspaceRoot)
          : classified.editedFile,
        status: item.status,
        isThinking: false,
      };
    }

    if (!latestConcreteLive && !isQuietLiveActivityKind(kindNorm) && !isFinishedStatus(item.status) && item.label.trim()) {
      latestConcreteLive = item;
    }
  }

  // 2. Next, check for actively running background task, running tool/event, or streaming thinking segment
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (seg.kind === "task" && isRunningStatus(seg.status)) {
      const cmd = seg.command?.trim();
      return {
        id: `task:${seg.taskId}`,
        source: "task",
        kind: "command",
        label: seg.title.trim() || seg.taskId,
        detail: cmd && cmd !== seg.title.trim() ? cmd : undefined,
        status: seg.status,
        isThinking: false,
      };
    }
    if (seg.kind === "tools" && seg.running) {
      const lastItem = seg.items[seg.items.length - 1] ?? seg.summary;
      const classified = classifyToolLabel(lastItem, input.workspaceRoot);
      return {
        id: `tools:${i}`,
        source: "segment",
        kind: classified.action,
        label: lastItem.trim() || seg.summary.trim(),
        filePath: classified.editedFile,
        status: "running",
        isThinking: classified.action === "thinking",
      };
    }
    if (seg.kind === "event" && seg.running) {
      const thinking = isThinkingSegment(seg);
      const isSubagent = seg.category?.trim().toLowerCase() === "subagent";
      const classified = classifyToolLabel(seg.label, input.workspaceRoot);
      const action: TurnActionKind = thinking
        ? "thinking"
        : isSubagent
          ? "agent"
          : classified.action === "tool"
            ? "event"
            : classified.action;
      return {
        id: `event:${i}`,
        source: "segment",
        kind: action,
        label: (seg.subagentTitle?.trim() || seg.label.trim()),
        detail: seg.detail?.trim() || undefined,
        status: "running",
        isThinking: thinking,
      };
    }
    if (seg.kind === "thinking" && seg.streaming) {
      return {
        id: `thinking:${i}`,
        source: "segment",
        kind: "thinking",
        label: seg.text.trim(),
        status: "running",
        isThinking: true,
      };
    }
  }

  // 2.2 Truly active thinking (e.g. next planning round after an intermediate commentary sentence)
  // takes priority over hiding beneath trailing text.
  if (latestActiveThinking) {
    return {
      id: latestActiveThinking.stepId || "live:thinking",
      source: "live",
      kind: "thinking",
      label: latestActiveThinking.label.trim(),
      detail: latestActiveThinking.detail?.trim() || undefined,
      status: latestActiveThinking.status,
      isThinking: true,
    };
  }

  if (!input.streaming) return null;

  // 2.5 If the turn is actively streaming trailing prose (text grew recently) and no concrete
  // tool/task/thinking is running, hide the bottom focus/waiting slot so live prose stays clean.
  // Once trailing text stalls (textActivelyStreaming === false), surface focus/waiting below.
  const tailSeg = segments.length > 0 ? segments[segments.length - 1] : null;
  const textActivelyStreaming = input.textActivelyStreaming ?? true;
  if (textActivelyStreaming && tailSeg?.kind === "text" && tailSeg.text.trim().length > 0) {
    return null;
  }

  // 3. Focus / non-finished concrete live activity while streaming
  if (latestFocus) {
    return {
      id: latestFocus.stepId || "live:focus",
      source: "live",
      kind: "thinking",
      label: latestFocus.label.trim(),
      detail: latestFocus.detail?.trim() || undefined,
      status: latestFocus.status || "running",
      isThinking: true,
    };
  }

  if (latestConcreteLive) {
    const classified = classifyLiveKind(latestConcreteLive, input.workspaceRoot);
    const detail = latestConcreteLive.detail?.trim();
    return {
      id: latestConcreteLive.stepId || "live:latest",
      source: "live",
      kind: classified.action,
      label: latestConcreteLive.label.trim(),
      detail: detail && detail !== latestConcreteLive.label.trim() ? detail : undefined,
      filePath: latestConcreteLive.filePath?.trim()
        ? normalizeEditedFilePath(latestConcreteLive.filePath, input.workspaceRoot)
        : classified.editedFile,
      status: latestConcreteLive.status || "running",
      isThinking: classified.action === "thinking",
    };
  }

  // 4. Streaming turn waiting for the next token or tool step
  return {
    id: "waiting",
    source: "waiting",
    kind: "thinking",
    label: "",
    status: "running",
    isThinking: true,
  };
}

function bumpAction(map: Partial<Record<TurnActionKind, number>>, action: TurnActionKind, delta = 1) {
  map[action] = (map[action] ?? 0) + delta;
}

function segmentDurationMs(segment: TurnSegment): number {
  if (segment.kind === "task") {
    return parseDurationTextMs(segment.duration);
  }
  if (segment.kind === "tools") {
    return parseDurationTextMs(segment.duration);
  }
  if (segment.kind === "thinking") {
    return typeof segment.durationMs === "number" && Number.isFinite(segment.durationMs) && segment.durationMs > 0
      ? Math.round(segment.durationMs)
      : 0;
  }
  if (segment.kind === "event") {
    const explicit = parseDurationTextMs(segment.duration);
    if (explicit > 0) return explicit;
    if (segment.detail) {
      const durMatch = /duration\s*[:：]\s*([^\n,;]+)/i.exec(segment.detail);
      if (durMatch) return parseDurationTextMs(durMatch[1]);
    }
  }
  return 0;
}

function isEmptyTextSegment(segment: TurnSegment): boolean {
  return segment.kind === "text" && segment.text.trim().length === 0;
}

/**
 * Finds the inclusive [start, end] index range of the turn's primary visible
 * text block.
 * - Normal case: contiguous non-empty text segments at the very end of the turn
 *   (ignoring trailing empty text) count as the final answer so intermediate
 *   commentary stays inside the collapsible turn process.
 * - Fallback case (finished turns ending with non-text segments, e.g. background
 *   Swarm wakeups followed by `read_board` / `swarm_wait` with no new prose):
 *   falls back to the latest contiguous non-empty text block (aligning with
 *   backend `flush_assistant_turn`'s `final_text`) so collapsing the process
 *   never swallows the entire assistant reply into a blank body.
 */
function findFinalAnswerRange(
  segments: readonly TurnSegment[],
  options: { allowNonTrailingFallback: boolean },
): { start: number; end: number } | null {
  let end = segments.length - 1;
  while (end >= 0 && isEmptyTextSegment(segments[end])) end--;
  if (end < 0) return null;

  if (segments[end].kind !== "text") {
    if (!options.allowNonTrailingFallback) return null;
    while (end >= 0 && (segments[end].kind !== "text" || isEmptyTextSegment(segments[end]))) {
      end--;
    }
    if (end < 0) return null;
  }

  let start = end;
  while (start > 0) {
    const prev = segments[start - 1];
    if (prev.kind === "text" && !isEmptyTextSegment(prev)) {
      start--;
    } else if (isEmptyTextSegment(prev)) {
      let probe = start - 1;
      while (probe >= 0 && isEmptyTextSegment(segments[probe])) probe--;
      if (probe >= 0 && segments[probe].kind === "text") {
        start = probe;
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return { start, end };
}

function detectStandoutReason(
  segment: TurnSegment,
  index: number,
  options: {
    standoutErrors: boolean;
    standoutRunningTasks: boolean;
    isStandoutSegment?: (segment: TurnSegment, index: number) => boolean;
  },
): TurnStandoutReason | null {
  if (options.isStandoutSegment?.(segment, index)) return "custom";
  if (options.standoutRunningTasks && segment.kind === "task" && isRunningStatus(segment.status)) {
    return "running-task";
  }
  if (options.standoutErrors) {
    if (segment.kind === "task" && isErrorSegment(segment)) return "error-task";
    if (segment.kind === "event" && isErrorSegment(segment)) return "error-event";
  }
  return null;
}

/**
 * Aggregates an assistant turn's segments/activities into structured foldable
 * batches, standalone final answer blocks, prominent standout blocks, summary
 * metrics, and the active step for live rendering.
 */
export function buildTurnFolds(input: BuildTurnFoldsInput): TurnFoldSummary {
  const segments = input.segments ?? [];
  const activities = input.activities ?? [];
  const liveActivities = input.liveActivities ?? [];
  const workspaceRoot = input.workspaceRoot ?? null;
  const standoutErrors = Boolean(input.standoutErrors);
  const standoutRunningTasks = input.standoutRunningTasks ?? true;

  const hasRunningSegment = segments.some(
    (seg) =>
      (seg.kind === "task" && isRunningStatus(seg.status)) ||
      (seg.kind === "tools" && Boolean(seg.running)) ||
      (seg.kind === "event" && Boolean(seg.running)) ||
      (seg.kind === "thinking" && Boolean(seg.streaming)),
  );
  const hasRunningLive = liveActivities.some(
    (item) => item.kind.trim().toLowerCase() !== "commentary" && isRunningStatus(item.status),
  );
  const isRunning = Boolean(input.streaming || hasRunningSegment || hasRunningLive);
  const isCancelled = Boolean(input.cancelled);

  const finalAnswerRange = findFinalAnswerRange(segments, {
    allowNonTrailingFallback: !isRunning,
  });

  const blocks: TurnBlock[] = [];
  const processBlocks: TurnBlock[] = [];
  const standoutBlocks: TurnStandoutBlock[] = [];
  const finalAnswerBlocks: TurnTextBlock[] = [];
  const batches: TurnBatchBlock[] = [];

  const totalActionCounts: Partial<Record<TurnActionKind, number>> = {};
  const totalEditedSet = new Set<string>();
  const totalEditedFiles: string[] = [];
  let totalSteps = 0;
  let totalTools = 0;
  let totalThinking = 0;
  let totalEvents = 0;
  let totalTasks = 0;
  let totalErrorCount = 0;
  let accumulatedDurationMs = 0;

  const recordEditedFile = (file: string, batchSet?: Set<string>, batchList?: string[]) => {
    if (!file) return;
    if (batchSet && batchList && !batchSet.has(file)) {
      batchSet.add(file);
      batchList.push(file);
    }
    if (!totalEditedSet.has(file)) {
      totalEditedSet.add(file);
      totalEditedFiles.push(file);
    }
  };

  let pendingStart = -1;
  let pendingSegments: TurnSegment[] = [];

  const flushBatch = (endIndex: number) => {
    if (pendingSegments.length === 0 || pendingStart < 0) {
      pendingStart = -1;
      pendingSegments = [];
      return;
    }

    const batchActionCounts: Partial<Record<TurnActionKind, number>> = {};
    const batchEditedSet = new Set<string>();
    const batchEditedFiles: string[] = [];
    let stepCount = 0;
    let toolCount = 0;
    let thinkingCount = 0;
    let eventCount = 0;
    let taskCount = 0;
    let durationMs = 0;
    let errorCount = 0;
    let batchRunning = false;

    for (const seg of pendingSegments) {
      durationMs += segmentDurationMs(seg);

      if (seg.kind === "tools") {
        const count = seg.items.length > 0 ? seg.items.length : seg.summary.trim() ? 1 : 0;
        stepCount += count;
        toolCount += count;
        if (seg.items.length > 0) {
          for (const item of seg.items) {
            const info = classifyToolLabel(item, workspaceRoot);
            bumpAction(batchActionCounts, info.action);
            bumpAction(totalActionCounts, info.action);
            if (info.editedFile) recordEditedFile(info.editedFile, batchEditedSet, batchEditedFiles);
          }
        } else if (seg.summary.trim()) {
          const info = classifyToolLabel(seg.summary, workspaceRoot);
          bumpAction(batchActionCounts, info.action);
          bumpAction(totalActionCounts, info.action);
          if (info.editedFile) recordEditedFile(info.editedFile, batchEditedSet, batchEditedFiles);
        }
        if (seg.running) batchRunning = true;
        if (isErrorSegment(seg)) errorCount += 1;
      } else if (seg.kind === "thinking") {
        stepCount += 1;
        thinkingCount += 1;
        bumpAction(batchActionCounts, "thinking");
        bumpAction(totalActionCounts, "thinking");
        if (seg.streaming) batchRunning = true;
      } else if (seg.kind === "event") {
        stepCount += 1;
        if (isThinkingSegment(seg)) {
          thinkingCount += 1;
          bumpAction(batchActionCounts, "thinking");
          bumpAction(totalActionCounts, "thinking");
        } else {
          eventCount += 1;
          const isSubagent = seg.category?.trim().toLowerCase() === "subagent";
          const info = classifyToolLabel(seg.label, workspaceRoot);
          const action: TurnActionKind = isSubagent ? "agent" : info.action === "tool" ? "event" : info.action;
          bumpAction(batchActionCounts, action);
          bumpAction(totalActionCounts, action);
          if (info.editedFile) recordEditedFile(info.editedFile, batchEditedSet, batchEditedFiles);
        }
        if (seg.running) batchRunning = true;
        if (isErrorSegment(seg)) errorCount += 1;
      } else if (seg.kind === "task") {
        stepCount += 1;
        toolCount += 1;
        taskCount += 1;
        bumpAction(batchActionCounts, "command");
        bumpAction(totalActionCounts, "command");
        if (isRunningStatus(seg.status)) batchRunning = true;
        if (isErrorSegment(seg)) errorCount += 1;
      }
    }

    const batch: TurnBatchBlock = {
      kind: "batch",
      key: turnBatchFoldKey(pendingStart),
      startIndex: pendingStart,
      endIndex,
      segments: pendingSegments,
      stepCount,
      toolCount,
      thinkingCount,
      eventCount,
      taskCount,
      actionCounts: batchActionCounts,
      editedFiles: batchEditedFiles,
      durationMs,
      hasError: errorCount > 0,
      errorCount,
      isRunning: batchRunning,
      isPureThinking: thinkingCount > 0 && toolCount === 0 && eventCount === 0 && taskCount === 0,
    };

    totalSteps += stepCount;
    totalTools += toolCount;
    totalThinking += thinkingCount;
    totalEvents += eventCount;
    totalTasks += taskCount;
    totalErrorCount += errorCount;
    accumulatedDurationMs += durationMs;

    blocks.push(batch);
    processBlocks.push(batch);
    batches.push(batch);

    pendingStart = -1;
    pendingSegments = [];
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];

    // Transparently ignore empty text segments so they never split consecutive batches
    if (isEmptyTextSegment(seg)) continue;

    if (seg.kind === "text") {
      flushBatch(i);
      const isFinalAnswer =
        finalAnswerRange !== null && i >= finalAnswerRange.start && i <= finalAnswerRange.end;
      const textBlock: TurnTextBlock = {
        kind: "text",
        index: i,
        text: seg.text,
        isFinalAnswer,
      };
      blocks.push(textBlock);
      if (isFinalAnswer) {
        finalAnswerBlocks.push(textBlock);
      } else {
        processBlocks.push(textBlock);
      }
      continue;
    }

    const standoutReason = detectStandoutReason(seg, i, {
      standoutErrors,
      standoutRunningTasks: standoutRunningTasks && !input.streaming,
      isStandoutSegment: input.isStandoutSegment,
    });

    if (standoutReason) {
      flushBatch(i);
      const standoutBlock: TurnStandoutBlock = {
        kind: "standout",
        index: i,
        reason: standoutReason,
        segment: seg,
      };
      blocks.push(standoutBlock);
      standoutBlocks.push(standoutBlock);

      // Still include standout segment metrics in turn totals
      accumulatedDurationMs += segmentDurationMs(seg);
      if (seg.kind === "task") {
        totalSteps += 1;
        totalTools += 1;
        totalTasks += 1;
        bumpAction(totalActionCounts, "command");
        if (isErrorSegment(seg)) totalErrorCount += 1;
      } else if (seg.kind === "event") {
        totalSteps += 1;
        if (isThinkingSegment(seg)) {
          totalThinking += 1;
          bumpAction(totalActionCounts, "thinking");
        } else {
          totalEvents += 1;
          bumpAction(totalActionCounts, "event");
        }
        for (const f of extractEditedFilesFromSegment(seg, workspaceRoot)) recordEditedFile(f);
        if (isErrorSegment(seg)) totalErrorCount += 1;
      } else if (seg.kind === "tools") {
        const count = seg.items.length > 0 ? seg.items.length : 1;
        totalSteps += count;
        totalTools += count;
        for (const f of extractEditedFilesFromSegment(seg, workspaceRoot)) recordEditedFile(f);
        if (isErrorSegment(seg)) totalErrorCount += 1;
      } else if (seg.kind === "thinking") {
        totalSteps += 1;
        totalThinking += 1;
        bumpAction(totalActionCounts, "thinking");
      }
      continue;
    }

    if (pendingStart < 0) pendingStart = i;
    pendingSegments.push(seg);
  }
  flushBatch(segments.length);

  // Fallback to legacy message.activities when segments contain no process steps
  if (totalSteps === 0 && activities.length > 0) {
    for (const act of activities) {
      const kindNorm = act.kind.trim().toLowerCase();
      if (isThinkingKind(kindNorm)) {
        totalThinking += 1;
        totalSteps += 1;
        bumpAction(totalActionCounts, "thinking");
      } else {
        totalTools += 1;
        totalSteps += 1;
        const info = classifyToolLabel(act.text, workspaceRoot);
        bumpAction(totalActionCounts, info.action);
        if (info.editedFile) recordEditedFile(info.editedFile);
      }
    }
  }

  // Merge edited files, durations, errors, and latest focus from liveActivities (during/right after streaming)
  let liveDurationMs = 0;
  let latestFocus: string | null = null;
  for (const item of liveActivities) {
    const kindNorm = item.kind.trim().toLowerCase();
    if (kindNorm === "focus") {
      const label = item.label.trim();
      if (label) latestFocus = label;
      continue;
    }
    if (kindNorm === "commentary") continue;
    const classified = classifyLiveKind(item, workspaceRoot);
    if (classified.editedFile) recordEditedFile(classified.editedFile);
    if (typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs > 0) {
      liveDurationMs += Math.round(item.durationMs);
    }
    if (isErrorStatus(item.status)) {
      totalErrorCount += 1;
    }
  }

  // Fallback to message.toolCount if segments & activities didn't populate toolCount
  if (totalTools === 0 && typeof input.toolCount === "number" && input.toolCount > 0) {
    totalTools = Math.floor(input.toolCount);
    totalSteps = Math.max(totalSteps, totalTools);
  }

  // Compute turn duration with clear priority:
  // 1. Explicit durationMs
  // 2. endedAtMs - startedAtMs (or nowMs - startedAtMs while running)
  // 3. Sum of known step durations (segments / liveActivities)
  let durationMs = 0;
  let hasDuration = false;
  if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    durationMs = Math.round(input.durationMs);
    hasDuration = true;
  } else if (
    typeof input.startedAtMs === "number" &&
    Number.isFinite(input.startedAtMs) &&
    input.startedAtMs > 0
  ) {
    const endRef =
      typeof input.endedAtMs === "number" && Number.isFinite(input.endedAtMs)
        ? input.endedAtMs
        : typeof input.nowMs === "number" && Number.isFinite(input.nowMs)
          ? input.nowMs
          : null;
    if (endRef != null && endRef >= input.startedAtMs) {
      durationMs = Math.round(endRef - input.startedAtMs);
      hasDuration = true;
    }
  }
  if (!hasDuration) {
    const stepSum = Math.max(accumulatedDurationMs, liveDurationMs);
    if (stepSum > 0) {
      durationMs = stepSum;
      hasDuration = true;
    }
  }

  const hasProcessContent = processBlocks.length > 0 && totalSteps > 0;
  const canFoldProcess = !isRunning && hasProcessContent;
  const defaultProcessCollapsed = canFoldProcess;

  const activeStep = isRunning
    ? pickActiveStep({
        streaming: Boolean(input.streaming),
        textActivelyStreaming: input.textActivelyStreaming,
        liveActivities,
        segments,
        workspaceRoot,
      })
    : null;

  return {
    blocks,
    processBlocks,
    standoutBlocks,
    finalAnswerBlocks,
    batches,
    canFoldProcess,
    defaultProcessCollapsed,
    isRunning,
    isCancelled,
    stepCount: totalSteps,
    toolCount: totalTools,
    thinkingCount: totalThinking,
    eventCount: totalEvents,
    taskCount: totalTasks,
    actionCounts: totalActionCounts,
    editedFiles: totalEditedFiles,
    durationMs,
    hasDuration,
    hasError: totalErrorCount > 0,
    errorCount: totalErrorCount,
    activeStep,
    latestFocus,
    workFoldKey: TURN_WORK_FOLD_KEY,
  };
}

// --- ReadingFolds & Fold State Helpers ---------------------------------------

/**
 * Default expanded state for turn chrome folds:
 * - "work" (whole turn process summary): collapsed once finished, expanded while running.
 * - "batch" (individual compact step batch): collapsed by default unless explicitly opened.
 */
export function defaultTurnFoldOpen(
  kind: "work" | "batch",
  options: { isRunning: boolean },
): boolean {
  if (kind === "work") return options.isRunning;
  return false;
}

/**
 * Reads a fold's effective open state from ReadingFolds while preserving:
 * 1. Explicit user open (`key` = true)
 * 2. Explicit user close (`${key}:closed` = true), even when `defaultOpen` is true
 * 3. Automatic expansion when global search hits force all `folds.read(...)` to true
 * 4. Seamless transition from running (`defaultOpen=true`) to finished (`defaultOpen=false`)
 */
export function readTurnFoldOpen(
  folds: ReadingFolds | undefined,
  key: string,
  defaultOpen: boolean,
): boolean {
  if (!folds) return defaultOpen;
  if (folds.read(key)) return true;
  if (folds.read(`${key}:closed`)) return false;
  return defaultOpen;
}

/**
 * Persists an explicit user open/close choice into ReadingFolds.
 */
export function writeTurnFoldOpen(
  folds: ReadingFolds | undefined,
  key: string,
  open: boolean,
): void {
  if (!folds) return;
  folds.write(key, open);
  folds.write(`${key}:closed`, !open);
}

/**
 * Toggles a fold in ReadingFolds and returns the resulting open state.
 */
export function toggleTurnFoldOpen(
  folds: ReadingFolds | undefined,
  key: string,
  defaultOpen: boolean,
): boolean {
  const next = !readTurnFoldOpen(folds, key, defaultOpen);
  writeTurnFoldOpen(folds, key, next);
  return next;
}

/**
 * Pure map-based fold state resolver for components or tests that keep overrides
 * in a plain Record instead of ReadingFolds.
 */
export function resolveFoldState(
  key: string,
  defaultOpen: boolean,
  overrides?: Readonly<Record<string, boolean>>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
    return Boolean(overrides[key]);
  }
  return defaultOpen;
}

/**
 * Returns a new override map with `key` explicitly set to `open`.
 */
export function setFoldOverride(
  overrides: Readonly<Record<string, boolean>>,
  key: string,
  open: boolean,
): Record<string, boolean> {
  return { ...overrides, [key]: open };
}
