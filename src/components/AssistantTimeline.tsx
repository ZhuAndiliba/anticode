import { invoke } from "../lib/backend";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  FilePenLine,
  FileText,
  FolderOpen,
  Info,
  RefreshCw,
  Search,
  Sparkles,
  StopCircle,
  Terminal,
  Wrench,
} from "lucide-solid";
import {
  Index,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  type JSX,
} from "solid-js";
import { MarkdownMessage, type FileLinkInfo } from "./MarkdownMessage";
import type { LightboxItem } from "./LightboxModal";
import type { MermaidBlockLabels } from "./MermaidBlock";
import { ICON_SIZE } from "./ui/iconSize";
import "./AssistantTimeline.css";
import { commonText, assistantTimelineText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import { childReadingFolds, type ReadingFolds } from "../lib/readingPosition";
import {
  buildTurnFolds,
  defaultTurnFoldOpen,
  formatTurnDuration,
  isRunningStatus,
  readTurnFoldOpen,
  toggleTurnFoldOpen,
  type ActiveStepSummary,
  type TurnActionKind,
  type TurnLiveActivity,
} from "../lib/turnFolds";

export type { TurnLiveActivity };

export type HistorySegment =
  | { kind: "text"; text: string }
  | {
      kind: "tools";
      summary: string;
      items: string[];
      duration?: string | null;
      running?: boolean;
    }
  | {
      kind: "event";
      label: string;
      detail?: string | null;
      category?: "thinking" | "reasoning" | "commentary" | "subagent" | "system" | string;
      duration?: string | null;
      running?: boolean;
      subagentId?: string | null;
      subagentTitle?: string | null;
    }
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

export type SubagentOpenInfo = {
  /** 子智能体标识（会话 ID / 任务 ID / 发送者名，视上游数据而定） */
  id?: string;
  /** 子智能体角色或标题 */
  title: string;
  /** 触发来源段落类型 */
  source: "tools" | "event" | "task";
  /** 可选原始详情，便于侧滑层在远程历史加载前展示即时上下文 */
  detail?: string | null;
};

export type AssistantTimelineTurnLabels = {
  runningElapsed?: (dur: string) => string;
  completedSummary?: (dur: string, steps: number) => string;
  completedStepsOnly?: (steps: number) => string;
  editedFilesCount?: (count: number) => string;
  liveWaiting?: string;
  expandDetails?: string;
  collapseDetails?: string;
};

const DEFAULT_TURN_LABELS: Required<AssistantTimelineTurnLabels> = {
  runningElapsed: (dur) => `已处理 ${dur}`,
  completedSummary: (dur, steps) => `已完成 ${dur} · ${steps} 步操作`,
  completedStepsOnly: (steps) => `已完成 ${steps} 步操作`,
  editedFilesCount: (count) => `编辑 ${count} 个文件`,
  liveWaiting: "正在处理…",
  expandDetails: "展开操作明细",
  collapseDetails: "收起操作明细",
};

type TaskLogTail = {
  content: string;
  truncated: boolean;
  sizeBytes: number;
  exists: boolean;
};

export type AssistantTimelineProps = {
  readingFolds?: ReadingFolds;
  host?: string;
  project?: string;
  segments: readonly HistorySegment[];
  streaming?: boolean;
  /** 2.2 回合收束：实时活动流（用于固定 28px 底部活动行与编辑文件统计） */
  liveActivities?: readonly TurnLiveActivity[] | null;
  /** 2.2 回合收束：回合开始时间戳（毫秒） */
  startedAtMs?: number | null;
  /** 2.2 回合收束：回合结束时间戳（毫秒） */
  endedAtMs?: number | null;
  /** 2.2 回合收束：显式回合总耗时（毫秒） */
  durationMs?: number | null;
  /** 2.2 回合收束：可注入本地化文案（带安全中文兜底） */
  turnLabels?: AssistantTimelineTurnLabels;
  onOpenFile?: (path: string) => void;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onFileLinkContextMenu?: (info: FileLinkInfo, event: MouseEvent) => void;
  onOpenSwarm?: (target?: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  onOpenCustomization?: (pluginId: string) => void;
  onOpenInBrowser?: (url: string) => void;
  onOpenLightbox?: (item: LightboxItem) => void;
  mermaidLabels?: MermaidBlockLabels;
  /** 2.3 预留：点击子智能体委派/消息行时打开单层侧滑层 */
  onOpenSubagent?: (info: SubagentOpenInfo) => void;
  /** 可选子智能体入口按钮文案（由上层从 locales 注入，避免散落硬编码） */
  openSubagentLabel?: string;
  onForkHere?: () => void;
  onQuote?: (text: string) => void;
  onAskBtw?: (text: string) => void;
  /** 2.2 预留：回合顶部计时 / 折叠头部自定义插槽（传入时覆盖内置顶部条） */
  turnHeader?: JSX.Element;
  /** 2.2 预留：运行中底部固定 28px 当前活动行自定义插槽（传入时优先渲染） */
  liveActivity?: JSX.Element;
  /** 2.2 预留：回合末尾紧凑脚栏插槽 */
  turnFooter?: JSX.Element;
};

type StepSemanticKind =
  | "thinking"
  | "subagent"
  | "command"
  | "read"
  | "edit"
  | "search"
  | "list"
  | "done"
  | "error"
  | "canceled"
  | "info"
  | "tool";

type ParsedStepText = {
  verb: string;
  object: string;
  kind: StepSemanticKind;
  isMono: boolean;
  subagentTitle: string | null;
};

const THINKING_LABEL_RE =
  /^(?:思考|深度思考|推理|思路|Thinking|Thought|Reasoning|Commentary)(?:\b|[\s：:·(（]|$)|思考过程|推理过程/i;
const SUBAGENT_FROM_RE = /^来自\s+(.+?)\s+的消息$/;
const SUBAGENT_LAUNCH_RE = /^(?:启动子\s*Agent|启动了\s*\d+\s*个子\s*Agent|委派子智能体|子\s*Agent|Subagent)/i;
const SUBAGENT_ITEM_RE = /^(?:启动子\s*Agent|委派子智能体|Subagent)\s*[：:]\s*(.+)$/i;

function splitVerbAndObject(raw: string): { verb: string; object: string } {
  const trimmed = raw.trim();
  const colonIdx = trimmed.search(/[：:]/);
  if (colonIdx > 0 && colonIdx <= 18) {
    const verb = trimmed.slice(0, colonIdx).trim();
    const object = trimmed.slice(colonIdx + 1).trim();
    if (verb && object) {
      return { verb, object };
    }
  }
  return { verb: trimmed, object: "" };
}

function classifyStepText(raw: string): ParsedStepText {
  const { verb, object } = splitVerbAndObject(raw);
  const full = raw.trim();
  const lower = full.toLowerCase();

  const subagentItemMatch = full.match(SUBAGENT_ITEM_RE);
  if (subagentItemMatch) {
    return {
      verb,
      object,
      kind: "subagent",
      isMono: false,
      subagentTitle: subagentItemMatch[1].trim() || object || full,
    };
  }
  const fromMatch = full.match(SUBAGENT_FROM_RE);
  if (fromMatch) {
    return {
      verb: full,
      object: "",
      kind: "subagent",
      isMono: false,
      subagentTitle: fromMatch[1].trim(),
    };
  }
  if (SUBAGENT_LAUNCH_RE.test(full) || lower.includes("invoke_subagent")) {
    return {
      verb,
      object,
      kind: "subagent",
      isMono: false,
      subagentTitle: object || full,
    };
  }
  if (THINKING_LABEL_RE.test(full)) {
    return { verb, object, kind: "thinking", isMono: false, subagentTitle: null };
  }
  if (/^(?:读取文件|查看文件|read_file|read\b)/i.test(verb)) {
    return { verb, object, kind: "read", isMono: Boolean(object), subagentTitle: null };
  }
  if (/^(?:编辑文件|写入文件|修改文件|edit_file|write_file|edit\b|write\b)/i.test(verb)) {
    return { verb, object, kind: "edit", isMono: Boolean(object), subagentTitle: null };
  }
  if (/^(?:检索代码|搜索|查找|search|grep|find)/i.test(verb)) {
    return { verb, object, kind: "search", isMono: Boolean(object), subagentTitle: null };
  }
  if (/^(?:列出目录|查看目录|list_dir|ls\b)/i.test(verb)) {
    return { verb, object, kind: "list", isMono: Boolean(object), subagentTitle: null };
  }
  if (/^(?:运行命令|执行命令|后台任务|run_command|command|terminal|shell)/i.test(verb)) {
    return { verb, object, kind: "command", isMono: Boolean(object), subagentTitle: null };
  }
  if (/失败|错误|error|failed/i.test(verb)) {
    return { verb, object, kind: "error", isMono: Boolean(object), subagentTitle: null };
  }
  if (/已取消|已停止|canceled|cancelled/i.test(verb)) {
    return { verb, object, kind: "canceled", isMono: Boolean(object), subagentTitle: null };
  }

  const looksLikeCodeOrPath =
    Boolean(object) &&
    (/[\\/]/.test(object) || /\.[a-z0-9]{1,8}(?::\d+)?$/i.test(object) || /^[a-z_][a-z0-9_-]*$/i.test(object));

  return {
    verb,
    object,
    kind: "tool",
    isMono: looksLikeCodeOrPath,
    subagentTitle: null,
  };
}

function actionKindToSemantic(kind: TurnActionKind): StepSemanticKind {
  switch (kind) {
    case "thinking":
      return "thinking";
    case "agent":
      return "subagent";
    case "command":
      return "command";
    case "read":
      return "read";
    case "edit":
      return "edit";
    case "search":
      return "search";
    case "list":
      return "list";
    case "event":
      return "info";
    default:
      return "tool";
  }
}

function isThinkingEvent(seg: Extract<HistorySegment, { kind: "event" }>): boolean {
  const cat = seg.category?.trim().toLowerCase();
  if (cat === "thinking" || cat === "reasoning" || cat === "commentary") return true;
  return THINKING_LABEL_RE.test(seg.label.trim());
}

function resolveEventSubagentInfo(
  seg: Extract<HistorySegment, { kind: "event" }>,
): SubagentOpenInfo | null {
  const cat = seg.category?.trim().toLowerCase();
  const fromMatch = seg.label.trim().match(SUBAGENT_FROM_RE);
  if (cat === "subagent" || seg.subagentId || seg.subagentTitle || fromMatch) {
    const title = seg.subagentTitle?.trim() || fromMatch?.[1]?.trim() || seg.label.trim();
    return {
      id: seg.subagentId?.trim() || fromMatch?.[1]?.trim() || undefined,
      title,
      source: "event",
      detail: seg.detail,
    };
  }
  return null;
}

function StepSemanticIcon(props: { kind: StepSemanticKind }): JSX.Element {
  return (
    <Switch fallback={<Wrench size={ICON_SIZE.sm} />}>
      <Match when={props.kind === "thinking"}>
        <Sparkles size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "subagent"}>
        <Bot size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "command"}>
        <Terminal size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "read"}>
        <FileText size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "edit"}>
        <FilePenLine size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "search"}>
        <Search size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "list"}>
        <FolderOpen size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "done"}>
        <CheckCircle2 size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "error"}>
        <AlertCircle size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "canceled"}>
        <StopCircle size={ICON_SIZE.sm} />
      </Match>
      <Match when={props.kind === "info"}>
        <Info size={ICON_SIZE.sm} />
      </Match>
    </Switch>
  );
}

function hasActiveTextSelection(): boolean {
  try {
    return Boolean(window.getSelection()?.toString());
  } catch {
    return false;
  }
}

function useTimelineFold(folds: () => ReadingFolds | undefined) {
  const [localOpen, setLocalOpen] = createSignal(false);
  const open = () => folds()?.read("open") ?? localOpen();
  const toggle = () => {
    const state = folds();
    if (state) state.write("open", !open());
    else setLocalOpen((prev) => !prev);
  };
  return [open, toggle] as const;
}

type StepRowHeaderProps = {
  iconKind: StepSemanticKind;
  verb: string;
  object?: string;
  objectMono?: boolean;
  running?: boolean;
  error?: boolean;
  expanded?: boolean;
  clickable?: boolean;
  showChevron?: boolean;
  alwaysShowChevron?: boolean;
  showOpenIndicator?: boolean;
  title?: string;
  trailing?: JSX.Element;
  action?: JSX.Element;
  onClick?: () => void;
};

function StepRowHeader(props: StepRowHeaderProps): JSX.Element {
  const isInteractive = () => Boolean(props.clickable ?? props.onClick);

  const handleClick = (e: MouseEvent) => {
    if (!props.onClick || hasActiveTextSelection()) return;
    e.stopPropagation();
    props.onClick();
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (!props.onClick) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      props.onClick();
    }
  };

  return (
    <div class="ag-tl-step-row">
      <div
        class="ag-tl-step"
        classList={{
          "is-clickable": isInteractive(),
          "is-open": Boolean(props.expanded),
          "is-running": Boolean(props.running),
          "is-error": Boolean(props.error),
          "is-chevron-visible": Boolean(props.alwaysShowChevron),
        }}
        role={isInteractive() ? "button" : undefined}
        tabIndex={isInteractive() ? 0 : undefined}
        aria-expanded={props.showChevron ? Boolean(props.expanded) : undefined}
        title={props.title}
        onMouseDown={isInteractive() ? (e) => e.detail > 1 && e.preventDefault() : undefined}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        <span
          class="ag-tl-step-icon"
          classList={{
            "is-loading": Boolean(props.running),
            "is-error": Boolean(props.error),
          }}
        >
          <StepSemanticIcon kind={props.iconKind} />
        </span>

        <span class="ag-tl-step-line">
          <span class="ag-tl-step-verb" classList={{ "ag-shimmer": Boolean(props.running) }}>
            {props.verb}
          </span>
          <Show when={props.object}>
            {(obj) => (
              <span
                class="ag-tl-step-object"
                classList={{
                  "is-mono": Boolean(props.objectMono),
                  "ag-shimmer": Boolean(props.running),
                }}
                title={obj()}
              >
                {obj()}
              </span>
            )}
          </Show>
        </span>

        <Show when={props.trailing}>
          <span class="ag-tl-trailing">{props.trailing}</span>
        </Show>

        <Show when={props.showOpenIndicator}>
          <ArrowUpRight size={ICON_SIZE.xs} class="ag-tl-open-arrow" />
        </Show>

        <Show when={props.showChevron}>
          <ChevronDown
            size={ICON_SIZE.xs}
            class="ag-tl-chevron"
            classList={{ "is-open": Boolean(props.expanded) }}
          />
        </Show>
      </div>

      <Show when={props.action}>
        <span class="ag-tl-step-action">{props.action}</span>
      </Show>
    </div>
  );
}

function LiveActivityRow(props: {
  step: ActiveStepSummary;
  waitingLabel: string;
}): JSX.Element {
  const display = createMemo(() => {
    const step = props.step;
    if (step.source === "waiting" || !step.label.trim()) {
      return {
        verb: props.waitingLabel,
        object: "",
        isMono: false,
        iconKind: "thinking" as StepSemanticKind,
      };
    }
    const parsed = classifyStepText(step.label);
    const object = parsed.object || step.detail?.trim() || step.filePath?.trim() || "";
    const isMono =
      parsed.isMono ||
      step.kind === "command" ||
      step.kind === "read" ||
      step.kind === "edit" ||
      Boolean(step.filePath);
    return {
      verb: parsed.verb || step.label.trim(),
      object: object && object !== parsed.verb ? object : "",
      isMono: Boolean(object) && isMono,
      iconKind: actionKindToSemantic(step.kind),
    };
  });

  return (
    <div class="ag-tl-live-activity" aria-live="polite">
      <StepRowHeader
        iconKind={display().iconKind}
        verb={display().verb}
        object={display().object}
        objectMono={display().isMono}
        running
        title={props.step.detail ? `${props.step.label} ${props.step.detail}` : props.step.label || props.waitingLabel}
      />
    </div>
  );
}

function ToolBatchRow(props: {
  summary: string;
  items: readonly string[];
  duration?: string | null;
  running?: boolean;
  readingFolds?: ReadingFolds;
  onOpenSubagent?: (info: SubagentOpenInfo) => void;
  openSubagentLabel?: string;
}): JSX.Element {
  const [open, toggle] = useTimelineFold(() => props.readingFolds);
  const parsedSummary = createMemo(() => classifyStepText(props.summary));

  const isSingleRedundant = createMemo(
    () =>
      props.items.length === 0 ||
      (props.items.length === 1 && props.items[0].trim() === props.summary.trim()),
  );

  const canExpand = createMemo(() => !isSingleRedundant());

  const singleSubagentInfo = createMemo<SubagentOpenInfo | null>(() => {
    if (!props.onOpenSubagent) return null;
    const summaryParsed = parsedSummary();
    if (props.items.length === 1) {
      const onlyParsed = classifyStepText(props.items[0]);
      if (onlyParsed.kind === "subagent" && onlyParsed.subagentTitle) {
        return {
          title: onlyParsed.subagentTitle,
          source: "tools",
          detail: props.items[0],
        };
      }
    }
    if (isSingleRedundant() && summaryParsed.kind === "subagent" && summaryParsed.subagentTitle) {
      return {
        title: summaryParsed.subagentTitle,
        source: "tools",
        detail: props.summary,
      };
    }
    return null;
  });

  const handleRowClick = () => {
    if (canExpand()) {
      toggle();
      return;
    }
    const subagent = singleSubagentInfo();
    if (subagent && props.onOpenSubagent) {
      props.onOpenSubagent(subagent);
    }
  };

  return (
    <div class="ag-tl-group" classList={{ "is-open": open() }}>
      <StepRowHeader
        iconKind={parsedSummary().kind}
        verb={parsedSummary().verb}
        object={parsedSummary().object}
        objectMono={parsedSummary().isMono}
        running={props.running}
        error={parsedSummary().kind === "error"}
        expanded={open()}
        clickable={canExpand() || Boolean(singleSubagentInfo())}
        showChevron={canExpand()}
        showOpenIndicator={!canExpand() && Boolean(singleSubagentInfo())}
        title={props.summary}
        trailing={
          <Show when={props.duration}>
            {(dur) => <span class="ag-tl-pill">{dur()}</span>}
          </Show>
        }
        onClick={canExpand() || singleSubagentInfo() ? handleRowClick : undefined}
      />

      <Show when={open() && canExpand()}>
        <div class="ag-tl-panel">
          <div class="ag-tl-tool-list">
            <Index each={props.items}>
              {(item) => {
                const parsed = createMemo(() => classifyStepText(item()));
                const subagentInfo = createMemo<SubagentOpenInfo | null>(() => {
                  const p = parsed();
                  if (!props.onOpenSubagent || p.kind !== "subagent" || !p.subagentTitle) return null;
                  return {
                    title: p.subagentTitle,
                    source: "tools",
                    detail: item(),
                  };
                });
                return (
                  <div
                    class="ag-tl-tool-item"
                    classList={{ "is-clickable": Boolean(subagentInfo()) }}
                    role={subagentInfo() ? "button" : undefined}
                    tabIndex={subagentInfo() ? 0 : undefined}
                    title={item()}
                    onClick={(e) => {
                      const info = subagentInfo();
                      if (!info || !props.onOpenSubagent || hasActiveTextSelection()) return;
                      e.stopPropagation();
                      props.onOpenSubagent(info);
                    }}
                    onKeyDown={(e) => {
                      const info = subagentInfo();
                      if (!info || !props.onOpenSubagent) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        props.onOpenSubagent(info);
                      }
                    }}
                  >
                    <span
                      class="ag-tl-tool-item-icon"
                      classList={{ "is-error": parsed().kind === "error" }}
                    >
                      <StepSemanticIcon kind={parsed().kind} />
                    </span>
                    <span class="ag-tl-tool-item-verb">{parsed().verb}</span>
                    <Show when={parsed().object}>
                      {(obj) => (
                        <span
                          class="ag-tl-tool-item-object"
                          classList={{ "is-mono": parsed().isMono }}
                        >
                          {obj()}
                        </span>
                      )}
                    </Show>
                    <Show when={subagentInfo()}>
                      <ArrowUpRight size={ICON_SIZE.xs} class="ag-tl-open-arrow" />
                    </Show>
                  </div>
                );
              }}
            </Index>
          </div>
        </div>
      </Show>
    </div>
  );
}

function EventRow(props: {
  event: Extract<HistorySegment, { kind: "event" }>;
  running?: boolean;
  readingFolds?: ReadingFolds;
  onOpenSubagent?: (info: SubagentOpenInfo) => void;
  openSubagentLabel?: string;
}): JSX.Element {
  const [open, toggle] = useTimelineFold(() => props.readingFolds);
  const thinking = createMemo(() => isThinkingEvent(props.event));
  const subagentInfo = createMemo(() => resolveEventSubagentInfo(props.event));
  const parsed = createMemo(() => classifyStepText(props.event.label));
  const hasDetail = () => Boolean(props.event.detail && props.event.detail.trim());

  const iconKind = createMemo<StepSemanticKind>(() => {
    if (thinking()) return "thinking";
    if (subagentInfo()) return "subagent";
    const p = parsed().kind;
    return p === "tool" ? "info" : p;
  });

  const canOpenSubagentDirect = createMemo(
    () => !hasDetail() && Boolean(subagentInfo() && props.onOpenSubagent),
  );

  const handleRowClick = () => {
    if (hasDetail()) {
      toggle();
      return;
    }
    const info = subagentInfo();
    if (info && props.onOpenSubagent) {
      props.onOpenSubagent(info);
    }
  };

  return (
    <div
      class="ag-tl-group"
      classList={{
        "is-open": open(),
        "is-thinking": thinking(),
      }}
    >
      <StepRowHeader
        iconKind={iconKind()}
        verb={parsed().verb}
        object={parsed().object}
        objectMono={parsed().isMono}
        running={props.running}
        error={iconKind() === "error"}
        expanded={open()}
        clickable={hasDetail() || canOpenSubagentDirect()}
        showChevron={hasDetail()}
        showOpenIndicator={canOpenSubagentDirect()}
        title={props.event.label}
        trailing={
          <Show when={props.event.duration}>
            {(dur) => <span class="ag-tl-pill">{dur()}</span>}
          </Show>
        }
        action={
          <Show when={hasDetail() && subagentInfo() && props.onOpenSubagent}>
            <button
              type="button"
              class="ag-tl-subagent-btn"
              title={props.openSubagentLabel ?? subagentInfo()!.title}
              aria-label={props.openSubagentLabel ?? subagentInfo()!.title}
              onClick={(e) => {
                e.stopPropagation();
                props.onOpenSubagent?.(subagentInfo()!);
              }}
            >
              <Show when={props.openSubagentLabel}>
                {(label) => <span>{label()}</span>}
              </Show>
              <ArrowUpRight size={ICON_SIZE.xs} />
            </button>
          </Show>
        }
        onClick={hasDetail() || canOpenSubagentDirect() ? handleRowClick : undefined}
      />

      <Show when={open() && hasDetail()}>
        <Show
          when={thinking()}
          fallback={
            <div class="ag-tl-panel">
              <div class="ag-tl-event-detail">{props.event.detail}</div>
            </div>
          }
        >
          <div class="ag-tl-thinking-body">{props.event.detail}</div>
        </Show>
      </Show>
    </div>
  );
}

function TaskCardRow(props: {
  readingFolds?: ReadingFolds;
  host?: string;
  task: Extract<HistorySegment, { kind: "task" }>;
}): JSX.Element {
  const [open, toggle] = useTimelineFold(() => props.readingFolds);
  const [liveLog, setLiveLog] = createSignal<string | null>(null);
  const [loadingLog, setLoadingLog] = createSignal(false);
  const [logError, setLogError] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  let logPreRef: HTMLPreElement | undefined;

  const isRunning = () => props.task.status === "running";
  const isFailed = () =>
    props.task.status === "failed" ||
    (props.task.exitCode !== null &&
      props.task.exitCode !== undefined &&
      props.task.exitCode !== 0);
  const isCanceled = () => props.task.status === "canceled";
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
        return zh.statusText;
      case "done":
        return commonText.completed;
      case "failed":
        return zh.statusText3;
      case "canceled":
        return zh.statusText4;
      default:
        return props.task.status || zh.statusText5;
    }
  };

  const firstCommandLine = () => {
    const cmd = props.task.command?.trim();
    if (!cmd) return "";
    const line = cmd.split(/\r?\n/).find((l) => l.trim().length > 0) ?? cmd;
    return line.length > 120 ? `${line.slice(0, 120)}…` : line;
  };

  const headerCommandObject = () => {
    const cmd = firstCommandLine();
    if (!cmd) return "";
    return cmd === props.task.title.trim() ? "" : cmd;
  };

  const taskIconKind = (): StepSemanticKind => {
    if (isFailed()) return "error";
    if (isCanceled()) return "canceled";
    return "command";
  };

  const handleCopyLog = async (e: MouseEvent) => {
    e.stopPropagation();
    const content = displayedLog() || props.task.command || "";
    if (!content) return;
    if (!(await copyText(content))) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div class="ag-tl-group ag-tl-task" data-status={props.task.status} classList={{ "is-open": open() }}>
      <StepRowHeader
        iconKind={taskIconKind()}
        verb={props.task.title}
        object={headerCommandObject()}
        objectMono={Boolean(headerCommandObject())}
        running={isRunning()}
        error={isFailed()}
        expanded={open()}
        clickable
        showChevron
        title={props.task.command ? `${props.task.title}\n${props.task.command}` : props.task.title}
        onClick={toggle}
        trailing={
          <>
            <Show when={props.task.duration}>
              {(dur) => <span class="ag-tl-pill">{dur()}</span>}
            </Show>
            <Show when={props.task.exitCode !== null && props.task.exitCode !== undefined}>
              <span
                class="ag-tl-pill"
                classList={{ "is-err": props.task.exitCode !== 0 }}
              >
                exit {props.task.exitCode}
              </span>
            </Show>
            <Show when={props.task.status !== "done"}>
              <span
                class="ag-tl-pill"
                classList={{
                  "is-running": isRunning(),
                  "is-err": props.task.status === "failed",
                }}
              >
                {statusText()}
              </span>
            </Show>
          </>
        }
      />

      <Show when={open()}>
        <div class="ag-tl-panel ag-tl-task-body">
          <div class="ag-tl-panel-bar">
            <span class="ag-tl-task-cmd" title={props.task.command ?? ""}>
              <Terminal size={ICON_SIZE.xs} />
              <code>{firstCommandLine() || props.task.taskId}</code>
            </span>
            <div class="ag-tl-panel-actions">
              <Show when={canTailRemote()}>
                <button
                  type="button"
                  class="ag-tl-panel-btn"
                  disabled={loadingLog()}
                  title={zh.title}
                  onClick={(e) => {
                    e.stopPropagation();
                    void fetchLiveLog();
                  }}
                >
                  <RefreshCw size={ICON_SIZE.xs} class={loadingLog() ? "ag-tl-spin" : ""} />
                  <span>{commonText.refresh}</span>
                </button>
              </Show>
              <button
                type="button"
                class="ag-tl-panel-btn"
                title={zh.title2}
                onClick={(e) => void handleCopyLog(e)}
              >
                <Show when={copied()} fallback={<Copy size={ICON_SIZE.xs} />}>
                  <Check size={ICON_SIZE.xs} />
                </Show>
                <span>{copied() ? commonText.copied : commonText.copy}</span>
              </button>
            </div>
          </div>
          <Show when={logError()}>
            {(err) => <div class="ag-tl-alert is-err">{zh.agTlTaskErr}{err()}</div>}
          </Show>
          <pre
            class="ag-tl-log"
            classList={{ "is-err": isFailed() }}
            ref={logPreRef}
          >
            {displayedLog() || (isRunning() ? zh.agTlTaskLog : zh.agTlTaskLog2)}
          </pre>
        </div>
      </Show>
    </div>
  );
}

const TEXT_STREAM_IDLE_MS = 1500;

export function AssistantTimeline(props: AssistantTimelineProps): JSX.Element {
  const [localStartedAtMs, setLocalStartedAtMs] = createSignal<number | null>(null);
  const [localEndedAtMs, setLocalEndedAtMs] = createSignal<number | null>(null);
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [localWorkOpen, setLocalWorkOpen] = createSignal<boolean | null>(null);
  const [textActivelyStreaming, setTextActivelyStreaming] = createSignal(false);
  let prevTailTextSnap = "";

  const labels = createMemo<Required<AssistantTimelineTurnLabels>>(() => ({
    runningElapsed: props.turnLabels?.runningElapsed ?? DEFAULT_TURN_LABELS.runningElapsed,
    completedSummary: props.turnLabels?.completedSummary ?? DEFAULT_TURN_LABELS.completedSummary,
    completedStepsOnly: props.turnLabels?.completedStepsOnly ?? DEFAULT_TURN_LABELS.completedStepsOnly,
    editedFilesCount: props.turnLabels?.editedFilesCount ?? DEFAULT_TURN_LABELS.editedFilesCount,
    liveWaiting: props.turnLabels?.liveWaiting ?? DEFAULT_TURN_LABELS.liveWaiting,
    expandDetails: props.turnLabels?.expandDetails ?? DEFAULT_TURN_LABELS.expandDetails,
    collapseDetails: props.turnLabels?.collapseDetails ?? DEFAULT_TURN_LABELS.collapseDetails,
  }));

  // Track streaming wall-clock elapsed time using untrack for internal timestamps
  // so recording start/end never self-triggers the effect.
  createEffect(() => {
    const streaming = Boolean(props.streaming);
    const externalStart = props.startedAtMs;
    if (streaming) {
      if (externalStart == null && untrack(localStartedAtMs) == null) {
        setLocalStartedAtMs(Date.now());
      }
      if (untrack(localEndedAtMs) != null) {
        setLocalEndedAtMs(null);
      }
    } else if (untrack(localStartedAtMs) != null && untrack(localEndedAtMs) == null) {
      setLocalEndedAtMs(Date.now());
    }
  });

  // Independent boolean memo (does NOT read nowMs) so the 1s timer effect never
  // self-subscribes or recreates its interval on each tick.
  const shouldTickTimer = createMemo(() => {
    if (props.streaming) return true;
    if (props.startedAtMs == null || props.endedAtMs != null) return false;
    const hasRunningSeg = props.segments.some(
      (seg) =>
        (seg.kind === "task" && isRunningStatus(seg.status)) ||
        (seg.kind === "tools" && Boolean(seg.running)) ||
        (seg.kind === "event" && Boolean(seg.running)),
    );
    if (hasRunningSeg) return true;
    return (props.liveActivities ?? []).some(
      (item) => item.kind.trim().toLowerCase() !== "commentary" && isRunningStatus(item.status),
    );
  });

  createEffect(() => {
    if (!shouldTickTimer()) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    onCleanup(() => window.clearInterval(timer));
  });

  const tailTextSnapshot = createMemo(() => {
    const segs = props.segments;
    if (segs.length === 0) return "";
    const lastIdx = segs.length - 1;
    const last = segs[lastIdx];
    if (last.kind !== "text") return "";
    if (last.text.trim().length === 0) return "";
    return `${lastIdx}:${last.text.length}`;
  });

  // Track whether the trailing text segment has actually grown within the last 1.5s.
  // Returns a primitive string from createMemo (including trailing whitespace length) so
  // unrelated segment array replacements never break the debounce window or flicker the cursor.
  createEffect(() => {
    const streaming = Boolean(props.streaming);
    const snap = tailTextSnapshot();
    if (!streaming || !snap) {
      prevTailTextSnap = snap;
      setTextActivelyStreaming(false);
      return;
    }
    const grew = snap !== prevTailTextSnap;
    prevTailTextSnap = snap;
    if (!grew) {
      setTextActivelyStreaming(false);
      return;
    }
    setTextActivelyStreaming(true);
    const timer = window.setTimeout(() => {
      setTextActivelyStreaming(false);
    }, TEXT_STREAM_IDLE_MS);
    onCleanup(() => window.clearTimeout(timer));
  });

  const effectiveStartedAtMs = () => props.startedAtMs ?? localStartedAtMs();
  const effectiveEndedAtMs = () => props.endedAtMs ?? localEndedAtMs();

  const turn = createMemo(() =>
    buildTurnFolds({
      segments: props.segments,
      liveActivities: props.liveActivities,
      streaming: props.streaming,
      textActivelyStreaming: textActivelyStreaming(),
      workspaceRoot: props.project,
      durationMs: props.durationMs,
      startedAtMs: effectiveStartedAtMs(),
      endedAtMs: props.streaming ? null : effectiveEndedAtMs(),
      nowMs: shouldTickTimer() ? nowMs() : null,
    }),
  );

  const defaultWorkOpen = createMemo(() =>
    defaultTurnFoldOpen("work", { isRunning: turn().isRunning }),
  );

  const processOpen = createMemo(() => {
    const summary = turn();
    if (!summary.canFoldProcess) return true;
    if (props.readingFolds) {
      return readTurnFoldOpen(props.readingFolds, summary.workFoldKey, defaultWorkOpen());
    }
    const override = localWorkOpen();
    return override === null ? defaultWorkOpen() : override;
  });

  const toggleProcess = () => {
    const summary = turn();
    if (!summary.canFoldProcess) return;
    if (props.readingFolds) {
      toggleTurnFoldOpen(props.readingFolds, summary.workFoldKey, defaultWorkOpen());
    } else {
      setLocalWorkOpen(!processOpen());
    }
  };

  const visibleIndicesWhenCollapsed = createMemo<ReadonlySet<number> | null>(() => {
    const summary = turn();
    if (!summary.canFoldProcess || processOpen()) return null;
    const keep = new Set<number>();
    for (const block of summary.standoutBlocks) keep.add(block.index);
    for (const block of summary.finalAnswerBlocks) keep.add(block.index);
    return keep;
  });

  const showRunningElapsed = createMemo(() => {
    if (!turn().isRunning) return false;
    return Boolean(props.streaming || effectiveStartedAtMs() != null || turn().hasDuration);
  });

  const runningElapsedText = createMemo(() => {
    const dur = formatTurnDuration(turn().durationMs, { minSeconds: 1 }) || "1s";
    return labels().runningElapsed(dur);
  });

  const workFoldTitle = createMemo(() => {
    const summary = turn();
    const dur = summary.hasDuration ? formatTurnDuration(summary.durationMs) : "";
    return dur
      ? labels().completedSummary(dur, summary.stepCount)
      : labels().completedStepsOnly(summary.stepCount);
  });

  const lastTextIndex = createMemo(() => {
    for (let i = props.segments.length - 1; i >= 0; i--) {
      const seg = props.segments[i];
      if (seg.kind === "text" && seg.text.trim().length > 0) return i;
    }
    for (let i = props.segments.length - 1; i >= 0; i--) {
      if (props.segments[i].kind === "text") return i;
    }
    return -1;
  });

  return (
    <div class="ag-timeline">
      <Show
        when={props.turnHeader}
        fallback={
          <>
            <Show when={showRunningElapsed()}>
              <div
                class="ag-tl-elapsed-live"
                title={
                  turn().latestFocus
                    ? `${runningElapsedText()} · ${turn().latestFocus}`
                    : runningElapsedText()
                }
              >
                <span class="ag-tl-elapsed-time">{runningElapsedText()}</span>
                <Show when={turn().latestFocus}>
                  {(focus) => (
                    <>
                      <span class="ag-tl-elapsed-sep" aria-hidden="true">·</span>
                      <span class="ag-tl-elapsed-focus">{focus()}</span>
                    </>
                  )}
                </Show>
              </div>
            </Show>
            <Show when={turn().canFoldProcess}>
              <div class="ag-tl-work-fold" classList={{ "is-open": processOpen() }}>
                <StepRowHeader
                  iconKind={turn().hasError ? "error" : "done"}
                  verb={workFoldTitle()}
                  error={turn().hasError}
                  expanded={processOpen()}
                  clickable
                  showChevron
                  alwaysShowChevron
                  title={processOpen() ? labels().collapseDetails : labels().expandDetails}
                  onClick={toggleProcess}
                  trailing={
                    <Show when={turn().editedFiles.length > 0}>
                      <span
                        class="ag-tl-pill"
                        title={turn().editedFiles.join("\n")}
                      >
                        {labels().editedFilesCount(turn().editedFiles.length)}
                      </span>
                    </Show>
                  }
                />
              </div>
            </Show>
          </>
        }
      >
        <div class="ag-tl-turn-header">{props.turnHeader}</div>
      </Show>

      <Index each={props.segments}>
        {(seg, idx) => {
          const isVisible = () => {
            const kept = visibleIndicesWhenCollapsed();
            return kept === null || kept.has(idx);
          };
          const asSegment = <K extends HistorySegment["kind"]>(kind: K) => {
            const current = seg();
            return current.kind === kind ? (current as Extract<HistorySegment, { kind: K }>) : undefined;
          };
          const foldKey = createMemo(() => {
            const current = seg();
            if (current.kind === "task") {
              const tid = current.taskId?.trim();
              return tid ? `task:${tid}` : `segment:task:${idx}`;
            }
            return `segment:${current.kind}:${idx}`;
          });
          const folds = createMemo(() => childReadingFolds(props.readingFolds, foldKey()));
          const isLastText = () => idx === lastTextIndex();
          const isTailSegment = () => idx === props.segments.length - 1;
          const suppressTailActions = () => isLastText() && Boolean(props.turnFooter);
          return (
            <Show when={isVisible()}>
              <Switch>
                <Match when={asSegment("text")}>
                  {(textSeg) => (
                    <div class="ag-tl-text">
                      <MarkdownMessage
                        role="assistant"
                        readingFolds={folds()}
                        host={props.host}
                        project={props.project}
                        text={textSeg().text}
                        streaming={Boolean(props.streaming && isTailSegment() && !turn().activeStep)}
                        showSuggestions={false}
                        showActions={!props.streaming && Boolean(textSeg().text) && !suppressTailActions()}
                        onOpenFile={props.onOpenFile}
                        onOpenFileAtLine={props.onOpenFileAtLine}
                        onFileLinkContextMenu={props.onFileLinkContextMenu}
                        onOpenSwarm={props.onOpenSwarm}
                        onOpenConversation={props.onOpenConversation}
                        onOpenCustomization={props.onOpenCustomization}
                        onOpenInBrowser={props.onOpenInBrowser}
                        onOpenLightbox={props.onOpenLightbox}
                        mermaidLabels={props.mermaidLabels}
                        onForkHere={isLastText() && !suppressTailActions() ? props.onForkHere : undefined}
                        onQuote={suppressTailActions() ? undefined : props.onQuote}
                        onAskBtw={suppressTailActions() ? undefined : props.onAskBtw}
                      />
                    </div>
                  )}
                </Match>
                <Match when={asSegment("tools")}>
                  {(toolSeg) => (
                    <ToolBatchRow
                      readingFolds={folds()}
                      summary={toolSeg().summary}
                      items={toolSeg().items}
                      duration={toolSeg().duration}
                      running={Boolean(toolSeg().running || (props.streaming && isTailSegment()))}
                      onOpenSubagent={props.onOpenSubagent}
                      openSubagentLabel={props.openSubagentLabel}
                    />
                  )}
                </Match>
                <Match when={asSegment("event")}>
                  {(evSeg) => (
                    <EventRow
                      readingFolds={folds()}
                      event={evSeg()}
                      running={Boolean(evSeg().running || (props.streaming && isTailSegment()))}
                      onOpenSubagent={props.onOpenSubagent}
                      openSubagentLabel={props.openSubagentLabel}
                    />
                  )}
                </Match>
                <Match when={asSegment("task")}>
                  {(taskSeg) => (
                    <TaskCardRow readingFolds={folds()} host={props.host} task={taskSeg()} />
                  )}
                </Match>
              </Switch>
            </Show>
          );
        }}
      </Index>

      <Show
        when={props.liveActivity}
        fallback={
          <Show when={turn().activeStep}>
            {(active) => (
              <LiveActivityRow step={active()} waitingLabel={labels().liveWaiting} />
            )}
          </Show>
        }
      >
        <div class="ag-tl-live-activity" aria-live="polite">
          {props.liveActivity}
        </div>
      </Show>

      <Show when={props.turnFooter}>
        <div class="ag-tl-turn-footer">{props.turnFooter}</div>
      </Show>
    </div>
  );
}
